// What the setup screen says and which buttons it shows, decided from the server's data.
import { accountName } from "../shared/provider-name.ts";
import {
  CHANGE_LABELS,
  homePath,
  type Features,
  type FirstLinesStatus,
  type Helper,
  type HelperSupport,
  type ScheduleWithoutModel,
  type SetupAgentStatus,
  type SetupRequest,
  type SkillStatus,
  type SuperpowersStatus,
} from "../shared/features.ts";
import type { ProviderEntry } from "../shared/usage.ts";

export { homePath };
import { weeklyDue } from "./review-view.ts";

/** The server's own sentence, without what Paseo wraps around a rejected request. */
export function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const message = "userMessage" in error && typeof error.userMessage === "string" ? error.userMessage : error.message;
  return message.replace(/^Request failed: /, "");
}

/** A connection read before a failed read says nothing about now. */
export function connectionText(connected: boolean, readError: unknown): string {
  if (readError) return "Unknown";
  return connected ? "Connected" : "Disconnected";
}

/**
 * The agent whose chat fills the screen, or null for the form. `chosen` is what the developer chose:
 * undefined until then, null for the form.
 */
export function shownChat(chosen: string | null | undefined, agent: SetupAgentStatus | null): string | null {
  if (chosen !== undefined) return chosen;
  return agent?.state === "active" ? agent.agentId : null;
}

/**
 * The header over the chat of `agentId`. `agent`: the plugin's last setup agent, null until it was read.
 * `done`: no setup question is open.
 */
export function chatText(agentId: string, agent: SetupAgentStatus | null, done: boolean): string {
  if (!agent) return "Loading the chat…";
  if (agent.agentId !== agentId) return "This chat has ended. Another one was started since.";
  if (agent.state === "active" && done) return "Every question has an answer, and all are saved. Write to the agent if something is left or for a summary, or end the chat.";
  if (agent.state === "active") return "Answer in the chat. Each answer is saved at once. You can close this screen and come back.";
  return agent.message ?? "The setup is done, and the agent is closed.";
}

/** Whether the form was read before the agent's last change. */
export function formIsOld(before: SetupAgentStatus | null | undefined, now: SetupAgentStatus | null): boolean {
  return Boolean(before && now) && (before!.saves !== now!.saves || before!.state !== now!.state);
}

export function scheduleText(
  { paused, nextRunAt }: Pick<ScheduleWithoutModel, "paused" | "nextRunAt">,
  provider: string,
  date: (value: string) => string,
): string {
  const next = nextRunAt ? `Next run: ${date(nextRunAt)}.` : "No next run.";
  return `Starts a ${provider} agent. ${paused ? "Paused." : next}`;
}

/** The model of a new lite agent: the one typed, else the default the user chose. */
export function liteModel(typed: string | null, defaultModel: string): string {
  const model = typed ?? defaultModel;
  if (model) return model;
  throw new Error("No model is chosen for lite agents: choose one in Settings → Plugins → Staff Level Paseo → Usage, under Lite agents.");
}

export type SkillAction = "install" | "update" | "replace" | "keep";

const SKILL_VIEWS: Record<SkillStatus["state"], { text: string; actions: SkillAction[] }> = {
  missing: { text: "Not installed", actions: ["install"] },
  installed: { text: "Installed", actions: [] },
  outdated: { text: "Installed, an older version", actions: ["update"] },
  changed: { text: "You changed it", actions: ["replace", "keep"] },
  foreign: { text: "Not from this plugin", actions: ["replace", "keep"] },
};

export function skillView(state: SkillStatus["state"]) {
  return SKILL_VIEWS[state];
}

export const REQUESTS_TITLE = "The setup agent asks for your yes";

export interface RequestView {
  title: string;
  /** What will happen. */
  text: string;
  /** The command that will run, where there is one. */
  command: string | null;
  yes: string;
  /** For a screen reader: which thing the button acts on. */
  yesLabel: string;
  /** Null while the change is being made. */
  no: string | null;
  noLabel: string;
}

const SKILL_WAS: Partial<Record<SkillStatus["state"], string>> = {
  outdated: "The copy there is an older version from this plugin.",
  changed: "You changed the copy there.",
  foreign: "The copy there is not from this plugin.",
};

/** A change that the setup agent asked for, in words for the developer. */
export function requestView({ state, change }: SetupRequest, home: string, nameOf: (provider: string) => string): RequestView {
  const running = state === "running";
  const label = CHANGE_LABELS[change.kind];
  if (change.kind === "superpowers") {
    const thing = `superpowers for ${nameOf(change.provider)}`;
    return {
      title: `Install ${thing}?`,
      text: "A free, separate set of skills from github.com/obra/superpowers. This command runs on the host:",
      command: change.command,
      yes: running ? "Installing…" : label,
      yesLabel: running ? `Installing ${thing}` : `Install ${thing}`,
      no: running ? null : "Do not install",
      noLabel: `Do not install ${thing}`,
    };
  }
  const { name, was } = change;
  const folder = homePath(change.folder, home);
  const thing = `the skill ${name} in ${folder}`;
  return {
    title: `Replace the skill ${name}?`,
    text: [`Folder: ${folder}.`, SKILL_WAS[was], "The plugin's version takes its place. The old copy is backed up first."].filter(Boolean).join(" "),
    command: null,
    yes: running ? "Replacing…" : label,
    yesLabel: running ? `Replacing ${thing}` : `Replace ${thing}`,
    no: running ? null : "Do not replace",
    noLabel: `Do not replace ${thing}`,
  };
}

/** Whether the buttons of a request work now. The server makes one install at a time. */
export function canAnswer({ state, change }: SetupRequest, requests: readonly SetupRequest[]): boolean {
  if (state === "running") return false;
  return change.kind !== "superpowers" || !requests.some((entry) => entry.state === "running" && entry.change.kind === "superpowers");
}

/** The one request that shows over the chat: the first that can be answered, else the one being made. */
export function requestOnTop(requests: readonly SetupRequest[]): SetupRequest | null {
  return requests.find((entry) => canAnswer(entry, requests)) ?? requests.find(({ state }) => state === "running") ?? null;
}

/** Over the chat, with how many requests there are. The one that shows is always the first. */
export function requestsTitle(count: number): string {
  return count > 1 ? `${REQUESTS_TITLE}: 1 of ${count}` : REQUESTS_TITLE;
}

/** The end of a path, which is the part that tells two paths apart. */
export function shortPath(path: string, keep: number): string {
  const segments = path.split(/[\\/]/).filter(Boolean);
  return segments.length > keep ? `…/${segments.slice(-keep).join("/")}` : path;
}

export interface SkillRow {
  key: string;
  name: string;
  state: SkillStatus["state"];
  /** The folders the row's buttons act on. */
  folders: SkillStatus[];
  where: string;
  /** Once the user chose Keep, only Replace: there is nothing left to ask, and a way back stays. */
  actions: SkillAction[];
}

function skillRow(key: string, folders: SkillStatus[], place: (text: string) => string): SkillRow {
  const { name, state } = folders[0]!;
  const { text, actions } = skillView(state);
  // Only a changed or foreign folder can be kept, so a row is answered when all of its folders are.
  const kept = folders.every((folder) => folder.kept);
  const where = kept ? `${place(text)}. Kept as it is.` : place(text);
  return { key, name, state, folders, where, actions: kept ? ["replace"] : actions };
}

/** One row for each skill, or one for each folder of a skill whose folders differ. */
export function skillRows(skills: readonly SkillStatus[], home: string): SkillRow[] {
  return [...new Set(skills.map(({ name }) => name))].sort().flatMap((name) => {
    const folders = skills.filter((skill) => skill.name === name).sort((a, b) => a.folder.localeCompare(b.folder));
    const [first] = folders;
    if (folders.every(({ state }) => state === first!.state)) {
      return [skillRow(name, folders, (text) => (folders.length > 1 ? `${text} in both folders` : text))];
    }
    return folders.map((skill) => (
      skillRow(`${name} ${skill.folder}`, [skill], (text) => `${homePath(skill.folder, home)}: ${text}`)
    ));
  });
}

export type SuperpowersView = {
  kind: "unknown" | "present" | "unchecked" | "no-harness" | "offer" | "declined";
  text: string;
};

export function superpowersView(
  status: SuperpowersStatus | null,
  choice: Features["superpowers"],
  nameOf: (provider: string) => string,
): SuperpowersView {
  if (!status) return { kind: "unknown", text: "Could not check whether Superpowers is there." };
  const found = status.foundIn.length > 0 ? `Installed for ${status.foundIn.map(nameOf).join(", ")}.` : "";
  if (status.installed) return { kind: "present", text: found };
  if (status.targets.length === 0) {
    if (status.unchecked.length === 0) {
      return { kind: "no-harness", text: "No coding agent on this machine takes Superpowers." };
    }
    const unchecked = `Could not check for ${status.unchecked.map(({ provider }) => nameOf(provider)).join(", ")}.`;
    return { kind: "unchecked", text: [found, unchecked].filter(Boolean).join(" ") };
  }
  const missing = `Not installed for ${status.targets.map(({ provider }) => nameOf(provider)).join(", ")}.`;
  if (choice === "declined") return { kind: "declined", text: `${missing} You said no thanks.` };
  return { kind: "offer", text: missing };
}

export interface InstallButton {
  label: string;
  disabled: boolean;
  failure: string | null;
}

/** The server runs one install at a time and refuses a second one, so each button waits for it. */
export function installButton(installs: SuperpowersStatus["installs"], provider: string): InstallButton {
  const own = installs.find((install) => install.provider === provider);
  return {
    label: own?.state === "running" ? "Installing…" : "Install",
    disabled: installs.some(({ state }) => state === "running"),
    failure: own?.state === "failed" ? `The install failed: ${own.reason}` : null,
  };
}

interface Working {
  firstLines: readonly { running: boolean }[];
  superpowers: { installs: readonly { state: string }[] } | null;
}

/** True while the server still works on something, so that the screens keep reading. */
export function setupBusy({ firstLines, superpowers }: Working): boolean {
  return firstLines.some(({ running }) => running)
    || (superpowers?.installs.some(({ state }) => state === "running") ?? false);
}

type Model = NonNullable<ProviderEntry["models"]>[number];

export function providerChoices(entries: readonly ProviderEntry[]) {
  return entries
    .filter((entry) => entry.enabled && entry.status !== "unavailable")
    .map((entry) => ({ value: entry.provider, label: entry.label ?? entry.provider, entry }));
}

/** What the provider select says about its list. `entries` is undefined until the list is read. */
export function providerHint(entries: readonly ProviderEntry[] | undefined, failed: boolean): string | undefined {
  if (!entries) return failed ? "The provider list is unavailable." : "Loading providers…";
  return providerChoices(entries).length > 0 ? undefined : "No provider can be chosen. Check Providers in Paseo's settings.";
}

/** What to know about the plugin's own agents on a provider before it is saved. Null when they are limited there. */
export function helperNote(support: readonly HelperSupport[], provider: string): string | null {
  if (!provider) return null;
  const checked = support.find((entry) => entry.provider === provider);
  return checked ? checked.note : "The plugin could not check what the agents can do here without asking. Open this screen again to try once more.";
}

/** The models a user can pick, with previous releases last. */
export function modelsOf(entry: ProviderEntry | undefined): Model[] {
  return (entry?.models ?? [])
    .filter((model) => model.isSelectable !== false)
    .sort((a, b) => Number(a.legacy ?? false) - Number(b.legacy ?? false));
}

export interface HelperDraft {
  provider: string;
  model: string;
  /** Null until chosen; "" is the model's own default. */
  effort: string | null;
}

export function draftOf(helper: Helper | null): HelperDraft {
  return helper ? { ...helper } : { provider: "", model: "", effort: null };
}

/** Null until every choice the model offers was made. */
export function helperFromDraft({ provider, model, effort }: HelperDraft, definition: Model | undefined): Helper | null {
  if (!provider || !model || !definition) return null;
  if (effort === null && definition.thinkingOptions?.length) return null;
  return { provider, model, effort: effort ?? "" };
}

/** Why there is no whole model choice yet, or null when there is one. */
export function choiceBlocker(draft: HelperDraft, definition: Model | undefined): string | null {
  if (helperFromDraft(draft, definition)) return null;
  if (!draft.provider) return "Choose a provider and a model first.";
  return definition && draft.model ? "Choose an effort first." : "Choose a model first.";
}

export function providerName(entries: readonly ProviderEntry[], provider: string): string {
  return entries.find((entry) => entry.provider === provider)?.label ?? provider;
}

/** A usage row's name: the same in the popover and in the breakdown. */
export function usageName(entries: readonly ProviderEntry[], account: string): string {
  return entries.find((entry) => entry.provider === account)?.label ?? accountName(account);
}

export function helperText(helper: Helper | null, entries: readonly ProviderEntry[]): string {
  if (!helper) return "None yet";
  const model = entries.find((entry) => entry.provider === helper.provider)?.models?.find(({ id }) => id === helper.model);
  const effortName = model?.thinkingOptions?.find(({ id }) => id === helper.effort)?.label ?? helper.effort;
  const effort = helper.effort ? `effort ${effortName}` : "the model's default effort";
  return `${providerName(entries, helper.provider)} · ${model?.label ?? helper.model}, ${effort}`;
}

export function sameHelper(saved: Helper | null, chosen: Helper): boolean {
  return saved?.provider === chosen.provider && saved.model === chosen.model && saved.effort === chosen.effort;
}

const REVIEW_DOES = "Once a week an agent reads your agents' summaries and usage and proposes changes to tools and skills. Nothing changes until you accept.";

export function reviewSwitch({ helper, review }: { helper: Helper | null; review: { enabled: boolean } }): string {
  if (!review.enabled) return `Off. ${REVIEW_DOES}`;
  return helper ? REVIEW_DOES : `${REVIEW_DOES} It runs only once a model is chosen above.`;
}

/** What choosing a model sets going, said beside the choice. */
export function modelNote(
  { helper, review, installedAt }: Pick<Features, "helper" | "review" | "installedAt">,
  now: number,
  date: (value: string) => string,
): string {
  if (!review.enabled) return "These agents use your plan. The weekly review is off.";
  if (helper) return "The weekly review runs on this model and uses your plan.";
  const starts = "Once you choose a model, the weekly review runs on it and uses your plan.";
  const due = weeklyDue(review.lastRunAt, installedAt);
  return due > now
    ? `${starts} The first run is due ${date(new Date(due).toISOString())}.`
    : `${starts} A week has passed since you installed, so the first run is within the hour.`;
}

/** The hints of the two switches: what is on, or what off means. */
export function modelRuleHint(on: boolean): string {
  return on
    ? "An agent that is created without a model is refused, with a message that asks for one. This goes for agents of other agents and of schedules too."
    : "Off. An agent without a model is created as Paseo does without this plugin, and the setup asks nothing about schedules without a model.";
}

export function copySkillsHint(on: boolean): string {
  return on
    ? "The plugin copies the skills that are missing at its first start, and asks about a copy that differs from its own."
    : "Off. The plugin copies no skill by itself and asks nothing about them. Copies that are there stay, and you can still install one below.";
}

export function dateLabel(value: string): string {
  return new Date(value).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** A rule of the form "Name: text", so that the name can stand out. */
export function ruleParts(rule: string): { title: string | null; text: string } {
  const named = /^([^:.]{1,30}):\s+([\s\S]*)$/.exec(rule);
  if (!named) return { title: null, text: rule };
  const [, title, text] = named;
  // Under its own heading the text starts a sentence.
  return { title: title!, text: text!.charAt(0).toUpperCase() + text!.slice(1) };
}

interface Project {
  projectId: string;
  projectDisplayName: string;
  projectCustomName?: string | null;
  projectRootPath: string;
}

export interface ProjectRow {
  id: string;
  name: string;
  folder: string;
  status: FirstLinesStatus | null;
}

// The plugin's own agents work in its data folder, which Paseo then lists as a project.
const OWN_DATA_PATTERN = /[\\/]plugin-data[\\/]staff-level-paseo(?:[\\/]|$)/;

export function projectRows(projects: readonly Project[], counts: readonly FirstLinesStatus[]): ProjectRow[] {
  return projects
    .filter((project) => !OWN_DATA_PATTERN.test(project.projectRootPath))
    .map((project) => ({
      id: project.projectId,
      name: project.projectCustomName || project.projectDisplayName,
      folder: project.projectRootPath,
      status: counts.find(({ folder }) => folder === project.projectRootPath) ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function firstLinesText(status: FirstLinesStatus | null): string {
  if (!status) return "Not counted.";
  if (!status.git) return "Not in Git, so its files stay as they are.";
  if (status.running) return "An agent is writing the first lines.";
  const { total, missing, error } = status;
  if (total === 0) return "No Markdown files.";
  if (missing === 0) return `All ${total} Markdown files have a first line.`;
  const count = `${missing} of ${total} Markdown ${total === 1 ? "file has" : "files have"} no first line.`;
  return error ? `${count} ${error}` : count;
}

/** Not where nothing is missing, nor outside Git: only Git can undo what the agent writes. */
export function offersWrite(status: FirstLinesStatus | null): boolean {
  return status === null || (status.git && (status.running || status.missing > 0));
}

/** Why the first lines of a project cannot be written now, or null when they can. */
export function writeBlocker(status: FirstLinesStatus | null, hasModel: boolean): string | null {
  if (!hasModel) return "Choose a model for the plugin's own agents first.";
  if (status?.running) return "An agent is already writing them.";
  if (status && status.missing === 0) return "Nothing to write.";
  return null;
}
