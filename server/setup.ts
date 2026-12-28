// The plugin's first steps, and what the setup screen reads and changes.
import type {
  Features,
  FeaturesChange,
  FirstLinesStatus,
  HelperSupport,
  ScheduleWithoutModel,
  SetupSnapshot,
  SkillStatus,
  SuperpowersStatus,
} from "../shared/features.ts";
import type { PaseoDaemon } from "./daemon.ts";
import { applyChange, type FeaturesStore } from "./features.ts";
import { LIGHT_GREP_INSTRUCTIONS } from "./light-grep.ts";
import { EVIDENCE_RULE, REVIEW_RULE, SUMMARY_RULE } from "./rules.ts";
import { isCompleted, noticeText, openQuestions, questionsFor, withoutModel, type ListedProvider, type SetupState } from "./setup-questions.ts";
import { withTimeLimit } from "./time-limit.ts";

/** Each count runs Git and reads the start of every Markdown file. */
const COUNTS_AT_ONCE = 4;
/** Paseo fails a screen's request after 30 seconds. */
const CHECK_WAIT_MS = 10_000;
const NOTICE_WAIT_MS = 5_000;
const RETRY_MS = 60_000;

interface SkillRequest {
  name: string;
  folder: string;
  replace: boolean;
}

export interface SetupDeps {
  features: FeaturesStore;
  skills: {
    status(): Promise<SkillStatus[]>;
    install(request: SkillRequest): Promise<SkillStatus>;
    /** Why the states cannot be trusted, when something needs the user. */
    problem?(): Promise<string | null>;
  };
  superpowers: { status(): Promise<SuperpowersStatus>; install(request: { provider: string }): Promise<SuperpowersStatus> };
  superpowersBenefits: string;
  /** The user's home folder. */
  home: string;
  firstLines: { status(folder: string): Promise<FirstLinesStatus> };
  /** The folders of Paseo's projects. */
  projects(): Promise<string[]>;
  /** How long the screen waits for all its checks together. */
  checkWaitMs?: number;
  /** What the plugin's own agents could do on each provider in Paseo. */
  helperSupport(): Promise<HelperSupport[]>;
  /** The providers that can be chosen, with their models. */
  providers(): Promise<ListedProvider[]>;
  schedules: Pick<PaseoDaemon, "newAgentSchedules" | "setScheduleModel">;
  /** Tells the user what the setup screen still asks. */
  notify(text: string): Promise<void>;
  noticeWaitMs?: number;
  /** How long until the first steps are tried again. */
  retryMs?: number;
}

/** Waits for `reading`; when it fails or takes too long, keeps the reason for the screen and gives the fallback. */
type OrProblem = <T, F>(what: string, reading: Promise<T>, fallback: F) => Promise<T | F>;

/** When to count the first lines of the projects, which reads every Markdown file. */
type Counting = "while-on" | "always";

/** The question that a saved choice answers. */
const ANSWERS: Partial<Record<keyof FeaturesChange, string>> = { review: "review", lightGrep: "light-grep", superpowers: "superpowers" };

const placeOf = ({ name, folder }: { name: string; folder: string }) => `${folder}/${name}`;

function settled(features: Features, questions: readonly string[]): Features {
  return { ...features, settledQuestions: [...new Set([...features.settledQuestions, ...questions])] };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class Setup {
  private readonly deps: SetupDeps;
  /** Skills that could not be copied since the plugin started, by place. */
  private readonly failedSkills = new Map<string, { problem: string; replace: boolean }>();
  /** Why the first steps cannot be done yet. */
  private startProblem: string | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private noticeSent = false;
  /** The questions that applied at the last look, by id. */
  private listed: ReadonlySet<string> = new Set();
  private stopped = false;

  constructor(deps: SetupDeps) {
    this.deps = deps;
  }

  /**
   * Installs each missing skill once, unless the user switched that off, and tries again at the next start where that failed: a skill
   * that the user deletes later stays deleted. Notifies the user, once for each start of the plugin,
   * until the setup is complete. Never rejects: while the setup choices or the skills
   * cannot be read, it tries again on its own, and the rest of the plugin goes on.
   */
  async start(): Promise<void> {
    try {
      await this.finishFirstCopy();
      this.startProblem = null;
    } catch (error) {
      const problem = `The skills were not copied yet: ${errorMessage(error)}`;
      if (problem !== this.startProblem) console.error(`[staff-level-paseo] ${problem}`);
      this.startProblem = problem;
      if (!this.stopped) this.retry = setTimeout(() => void this.start(), this.deps.retryMs ?? RETRY_MS).unref();
    }
    await withTimeLimit(this.sendNotice(), this.deps.noticeWaitMs ?? NOTICE_WAIT_MS).catch((error: unknown) => {
      console.error(`[staff-level-paseo] the setup notice was not sent in time: ${errorMessage(error)}`);
    });
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
  }

  async read(): Promise<SetupSnapshot> {
    const state = await this.look("while-on");
    const { features, skills, superpowers, schedules, helperSupport, firstLines, problems } = state;
    return {
      features,
      open: state.completed ? [] : openQuestions(state).map(({ id, title }) => ({ id, title })),
      schedules: [...schedules],
      helperSupport,
      skills: [...skills],
      superpowers,
      superpowersBenefits: this.deps.superpowersBenefits,
      rules: [EVIDENCE_RULE, REVIEW_RULE, SUMMARY_RULE, ...(features.lightGrep.enabled ? [LIGHT_GREP_INSTRUCTIONS] : [])],
      firstLines,
      home: this.deps.home,
      problems,
    };
  }

  /** Checks the machine, and notes when no question is open any more. */
  async look(counting: Counting): Promise<SetupState> {
    const { skills, superpowers } = this.deps;
    let features = await this.deps.features.read();
    const problems: string[] = [];
    const timeUp = new AbortController();
    const timer = setTimeout(() => timeUp.abort(), this.deps.checkWaitMs ?? CHECK_WAIT_MS);
    const tooSlow = new Promise<never>((_resolve, reject) => {
      timeUp.signal.addEventListener("abort", () => reject(new Error("This takes too long.")));
    });
    tooSlow.catch(() => undefined);
    const orProblem: OrProblem = async (what, reading, fallback) => {
      try {
        return await Promise.race([reading, tooSlow]);
      } catch (error) {
        problems.push(`${what}: ${errorMessage(error)}`);
        return fallback;
      }
    };
    const listing = this.deps.providers();
    const [skillStates, superpowersState, schedules, firstLines, providers, helperSupport, skillProblem] = await Promise.all([
      orProblem("The skills could not be checked", skills.status(), null),
      orProblem("The superpowers skills could not be checked", superpowers.status(), null),
      features.requireModel ? orProblem("The schedules could not be checked", this.schedulesWithoutModel(listing), null) : [],
      counting === "always" || features.lightGrep.enabled ? this.countFirstLines(features.lightGrep.folders, orProblem, timeUp.signal) : [],
      orProblem("The models could not be listed", listing, []),
      orProblem("The providers for the helper model could not be checked", this.deps.helperSupport(), []),
      skills.problem ? orProblem("The skills could not be checked", skills.problem(), undefined) : null,
    ]);
    clearTimeout(timer);
    this.forgetCopied(skillStates ?? []);
    problems.unshift(...[...this.failedSkills.values()].map(({ problem }) => problem));
    if (skillProblem) problems.push(skillProblem);
    if (this.startProblem && skillStates?.some(({ state }) => state === "missing")) problems.push(this.startProblem);
    if (superpowersState?.installed) features = await this.rememberSuperpowers(features);
    const facts = { features, skills: skillStates ?? [], superpowers: superpowersState, schedules: schedules ?? [] };
    // A damaged record can hide a skill that differs.
    const skillsChecked = !features.copySkills || (skillStates !== null && skillProblem === null);
    const checked = skillsChecked && superpowersState !== null && schedules !== null;
    if (features.setupCompletedAt === null && isCompleted(facts, checked)) features = await this.complete();
    this.listed = new Set(questionsFor(facts, []).map(({ id }) => id));
    return { ...facts, features, providers, helperSupport, firstLines, problems, completed: features.setupCompletedAt !== null };
  }

  /** Saves choices. Each one also answers its question, where the choice alone would not show that. */
  save(change: FeaturesChange): Promise<Features> {
    const answered = Object.keys(change).flatMap((key) => ANSWERS[key as keyof FeaturesChange] ?? []);
    return this.deps.features.update((features) => settled(applyChange(features, change), answered));
  }

  /** Leaves a question as it is. */
  async skip(question: string): Promise<Features> {
    if (!this.listed.has(question)) await this.look("while-on");
    if (!this.listed.has(question)) throw new Error(`${question} is not one of the setup questions.`);
    return this.deps.features.update((features) => settled(features, [question]));
  }

  /** Ends the setup with what is chosen by now. */
  skipRest(): Promise<Features> {
    return this.complete();
  }

  async setScheduleModel(id: string, model: string): Promise<void> {
    const schedule = (await this.schedulesWithoutModel(this.deps.providers())).find((entry) => entry.id === id);
    if (!schedule) throw new Error("This schedule has a model already, or is gone.");
    if (!schedule.models.some((entry) => entry.id === model)) throw new Error(`${model} is not a model of ${schedule.provider}.`);
    await this.deps.schedules.setScheduleModel(id, model);
  }

  removeKeep(item: string): Promise<Features> {
    return this.deps.features.update((features) => ({ ...features, keep: features.keep.filter((kept) => kept !== item) }));
  }

  async installSkill(request: SkillRequest): Promise<SkillStatus> {
    const status = await this.copySkill(request);
    await this.settle([placeOf(request)]);
    return status;
  }

  async installSuperpowers(provider: string): Promise<SuperpowersStatus> {
    const status = await this.deps.superpowers.install({ provider });
    await this.deps.features.update((features) => settled(features, ["superpowers"]));
    if (status.installed) await this.rememberSuperpowers(await this.deps.features.read());
    return status;
  }

  superpowersStatus(): Promise<SuperpowersStatus> {
    return this.deps.superpowers.status();
  }

  private async copySkill(request: SkillRequest): Promise<SkillStatus> {
    const { name, folder } = request;
    try {
      const status = await this.deps.skills.install(request);
      this.failedSkills.delete(placeOf(request));
      return status;
    } catch (error) {
      const problem = `The skill ${name} was not installed in ${folder}: ${errorMessage(error)}`;
      this.failedSkills.set(placeOf(request), { problem, replace: request.replace });
      console.error(`[staff-level-paseo] ${problem}`);
      throw error;
    }
  }

  /**
   * Drops the failures that no longer matter: the skill is the plugin's now, or, for a copy that was to
   * fill an empty place, the user has put one there. A failed Replace left the user's skill as it was.
   */
  private forgetCopied(states: readonly SkillStatus[]): void {
    for (const status of states) {
      const failure = this.failedSkills.get(placeOf(status));
      if (!failure) continue;
      const theirs = status.state === "foreign" || status.state === "changed";
      if (status.state === "installed" || (theirs && !failure.replace)) this.failedSkills.delete(placeOf(status));
    }
  }

  private async sendNotice(): Promise<void> {
    const features = await this.deps.features.read();
    if (this.noticeSent || features.setupCompletedAt !== null) return;
    this.noticeSent = true;
    // The machine is checked, which takes a while, only when the choices alone leave nothing open.
    const byChoices = openQuestions({ features, skills: [], superpowers: null, schedules: [] });
    if (byChoices.length > 0) return this.deps.notify(noticeText(byChoices));
    const state = await this.look("while-on");
    if (!state.completed) await this.deps.notify(noticeText(openQuestions(state)));
  }

  private complete(): Promise<Features> {
    return this.deps.features.update((features) => ({
      ...features, setupCompletedAt: features.setupCompletedAt ?? new Date().toISOString(),
    }));
  }

  private async schedulesWithoutModel(listing: Promise<ListedProvider[]>): Promise<ScheduleWithoutModel[]> {
    // Without the models, the schedules are still worth telling.
    const [saved, providers] = await Promise.all([this.deps.schedules.newAgentSchedules(), listing.catch(() => [])]);
    return withoutModel(saved, providers);
  }

  /** Rejects when there is nothing to go by: the choices or the skills cannot be read. */
  private async finishFirstCopy(): Promise<void> {
    const { settledSkills, copySkills } = await this.deps.features.read();
    if (settledSkills === null || !copySkills) return;
    const statuses = await this.deps.skills.status();
    const open = statuses.filter((status) => !settledSkills.includes(placeOf(status)));
    await this.settle(open.filter(({ state }) => state !== "missing").map(placeOf));
    let failed = false;
    for (const { name, folder } of open.filter(({ state }) => state === "missing")) {
      const copied = await this.copySkill({ name, folder, replace: false }).then(() => true, () => false);
      if (copied) await this.settle([placeOf({ name, folder })]);
      else failed = true;
    }
    if (!failed) await this.deps.features.update((features) => ({ ...features, settledSkills: null }));
  }

  /** Remembers places that the first copy must not touch again. */
  private async settle(places: readonly string[]): Promise<void> {
    const { settledSkills } = await this.deps.features.read();
    if (settledSkills === null || places.every((place) => settledSkills.includes(place))) return;
    await this.deps.features.update((features) => ({
      ...features,
      settledSkills: features.settledSkills && [...new Set([...features.settledSkills, ...places])],
    }));
  }

  private async countFirstLines(picked: readonly string[], orProblem: OrProblem, timeUp: AbortSignal): Promise<FirstLinesStatus[]> {
    const projects = await orProblem("The projects could not be listed", this.deps.projects(), []);
    const folders = [...new Set([...projects, ...picked])];
    const waiting = [...folders];
    const counts = new Map<string, FirstLinesStatus>();
    const never = new Promise<never>(() => {});
    const countNext = async (): Promise<void> => {
      for (let folder = waiting.shift(); folder !== undefined; folder = waiting.shift()) {
        const count = await orProblem(folder, timeUp.aborted ? never : this.countExisting(folder), null);
        if (count) counts.set(folder, count);
      }
    };
    await Promise.all(Array.from({ length: COUNTS_AT_ONCE }, countNext));
    return folders.flatMap((folder) => counts.get(folder) ?? []);
  }

  /**
   * Null for a folder that is gone: nobody can solve that on the screen. It stays among the choices, because
   * a drive can come back.
   */
  private async countExisting(folder: string): Promise<FirstLinesStatus | null> {
    try {
      return await this.deps.firstLines.status(folder);
    } catch (error) {
      const { code, path } = error as NodeJS.ErrnoException;
      if (code === "ENOENT" && path === folder) return null;
      throw error;
    }
  }

  private async rememberSuperpowers(features: Features): Promise<Features> {
    if (features.superpowers === "installed") return features;
    return this.deps.features.update((saved) => ({ ...saved, superpowers: "installed" }));
  }
}
