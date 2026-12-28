// The questions of the setup: which apply to this user, which still have no answer, and what counts as one.
// The form, the setup agent and the start notice all go by this list.
import { homedir } from "node:os";
import {
  homePath,
  type Features,
  type FirstLinesStatus,
  type HelperSupport,
  type ScheduleWithoutModel,
  type SkillStatus,
  type SuperpowersStatus,
} from "../shared/features.ts";
import type { SavedSchedule } from "./daemon.ts";
import { isChosen } from "./model-gate.ts";

/** A provider that can be chosen now. */
export interface ListedProvider {
  provider: string;
  label: string;
  /** Null while they cannot be read. */
  models: Array<{ id: string; label: string; efforts?: string[] }> | null;
}

interface ProviderEntry {
  provider: string;
  label?: string;
  enabled: boolean;
  status: string;
  models?: ReadonlyArray<{ id: string; label: string; isSelectable?: boolean; legacy?: boolean; thinkingOptions?: ReadonlyArray<{ id: string }> }>;
}

/** What Paseo says about its providers, as a user can choose from it. Previous models come last. */
export function listedProviders(entries: readonly ProviderEntry[]): ListedProvider[] {
  return entries.filter(({ enabled, status }) => enabled && status !== "unavailable").map(({ provider, label, status, models }) => ({
    provider,
    label: label ?? provider,
    models: status !== "ready" || !models ? null : models
      .filter(({ isSelectable }) => isSelectable !== false)
      .sort((a, b) => Number(a.legacy ?? false) - Number(b.legacy ?? false))
      .map((model) => ({ id: model.id, label: model.label, efforts: (model.thinkingOptions ?? []).map(({ id }) => id) })),
  }));
}

/** What the questions depend on. */
export interface SetupFacts {
  features: Features;
  skills: readonly SkillStatus[];
  /** Null when that could not be checked. */
  superpowers: SuperpowersStatus | null;
  schedules: readonly ScheduleWithoutModel[];
}

/** One look at the machine: the facts, and what helps to answer. */
export interface SetupState extends SetupFacts {
  providers: ListedProvider[];
  helperSupport: HelperSupport[];
  firstLines: FirstLinesStatus[];
  problems: string[];
  completed: boolean;
}

export type QuestionKind = "helper" | "review" | "light-grep" | "superpowers" | "skill" | "schedule";

export interface SetupQuestion {
  id: string;
  kind: QuestionKind;
  title: string;
  open: boolean;
  /** How it is now. */
  now: string;
  /** The answers that can be saved. Empty where the plugin can only show what to do. */
  answers: string[];
}

export const SUPERPOWERS_QUESTION = "superpowers";
export const skillQuestion = ({ name, folder }: Pick<SkillStatus, "name" | "folder">) => `skill:${folder}/${name}`;
export const scheduleQuestion = ({ id }: Pick<ScheduleWithoutModel, "id">) => `schedule:${id}`;

const SKILL_NOW: Partial<Record<SkillStatus["state"], string>> = {
  outdated: "an older version from this plugin",
  changed: "a copy of the plugin's skill that was changed",
  foreign: "a skill that this plugin did not write",
};

/** Each question that applies, in the order to ask. One with nothing to decide is left out. Titles write the home folder as ~. */
export function questionsFor(
  { features, skills, superpowers, schedules }: SetupFacts,
  providers: readonly ListedProvider[],
  home = homedir(),
): SetupQuestion[] {
  const { helper, review, lightGrep, settledQuestions, copySkills, requireModel } = features;
  const question = (id: string, kind: QuestionKind, title: string, now: string, answers: string[], answered = false): SetupQuestion => (
    { id, kind, title, open: !answered && !settledQuestions.includes(id), now, answers }
  );
  const onOff = (enabled: boolean) => (enabled ? "on" : "off");
  const models = providers.flatMap((entry) => (entry.models ?? []).map(({ id }) => `${entry.provider}/${id}`));
  const questions = [
    question("helper", "helper", "Model for the plugin's own agents", helper ? `${helper.provider}/${helper.model}` : "none", models, helper !== null),
  ];
  // Without that model the review cannot run, so there is nothing to decide.
  if (helper) questions.push(question("review", "review", "Weekly review", onOff(review.enabled), ["on", "off"], !review.enabled));
  questions.push(question("light-grep", "light-grep", "Light grep", onOff(lightGrep.enabled), ["on", "off"], lightGrep.enabled));
  if (superpowers && !superpowers.installed && superpowers.targets.length > 0) {
    const missing = superpowers.targets.map(({ provider }) => provider).join(", ");
    const installs = superpowers.targets.filter(({ automatic }) => automatic).map(({ provider }) => `install:${provider}`);
    questions.push(question(SUPERPOWERS_QUESTION, "superpowers", "Superpowers skills", `missing for ${missing}`, [...installs, "no"], features.superpowers !== "ask"));
  }
  for (const skill of copySkills ? skills : []) {
    const now = SKILL_NOW[skill.state];
    if (!now || skill.kept) continue;
    const answers = skill.state === "outdated" ? ["replace"] : ["replace", "keep"];
    questions.push(question(skillQuestion(skill), "skill", `Skill ${skill.name} in ${homePath(skill.folder, home)}`, now, answers));
  }
  // With the model rule off, such a schedule runs as it does without this plugin.
  for (const schedule of requireModel ? schedules : []) {
    questions.push(question(scheduleQuestion(schedule), "schedule", `Schedule "${schedule.name}"`, "no model", schedule.models.map(({ id }) => id)));
  }
  return questions;
}

export function openQuestions(facts: SetupFacts): SetupQuestion[] {
  return questionsFor(facts, []).filter(({ open }) => open);
}

const NOTICE_NAMES: Record<QuestionKind, string> = {
  helper: "the model for the plugin's own agents",
  review: "the weekly review",
  "light-grep": "light grep",
  superpowers: "the superpowers skills",
  skill: "skills that differ from the plugin's",
  schedule: "schedules without a model",
};

/** The text of the start notice. It leaves out the user's own names, because it can show on a locked phone. */
export function noticeText(open: readonly SetupQuestion[]): string {
  if (open.length === 0) return "A check failed, so the setup may not be complete. The setup screen says which one.";
  const names = [...new Set(open.map(({ kind }) => NOTICE_NAMES[kind]))];
  return `Still to choose: ${names.join(", ")}. Use the form, or let an agent ask you.`;
}

/** `checked`: every check worked, so that no question is missing from the list. */
export function isCompleted(facts: SetupFacts, checked: boolean): boolean {
  return checked && openQuestions(facts).length === 0;
}

/** The schedules whose next run the model gate would refuse. */
export function withoutModel(schedules: readonly SavedSchedule[], providers: readonly ListedProvider[]): ScheduleWithoutModel[] {
  return schedules.flatMap(({ id, name, provider, model, paused, nextRunAt }) => {
    const models = providers.find((entry) => entry.provider === provider)?.models;
    if (isChosen(model ?? undefined) || models?.length === 0) return [];
    return [{
      id,
      name: name ?? "Schedule without a name",
      provider,
      paused,
      nextRunAt,
      models: (models ?? []).map(({ id: model, label }) => ({ id: model, label })),
      command: `paseo schedule update ${id} --model <model>`,
    }];
  });
}
