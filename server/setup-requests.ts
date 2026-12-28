// The two changes that the setup agent can only ask for: replacing a skill and installing superpowers. A
// button on the setup screen does them, and no tool, so that the agent cannot act on a yes nobody gave.
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { homePath, type FeaturesChange, type SetupChange, type SuperpowersStatus } from "../shared/features.ts";
import type { SavedRequest, SetupAgent } from "./setup-agent.ts";
import { questionsFor, skillQuestion, SUPERPOWERS_QUESTION, type SetupState } from "./setup-questions.ts";
import type { Setup } from "./setup.ts";

/** How often an install that runs is looked at, as the setup form does. */
const INSTALL_CHECK_MS = 5_000;
/** The developer reads this in the chat too, so it names no tool. */
const GO_ON = "(The plugin wrote this, not the developer. Look at the setup again and go on.)";

class StillInstalling extends Error {
  constructor() {
    super("Another install is still running. Press again when it is done.");
  }
}

export interface SetupRequestsDeps {
  setup: Pick<Setup, "look" | "installSkill" | "installSuperpowers" | "superpowersStatus">;
  agent: Pick<SetupAgent, "atWork" | "requests" | "saveRequests" | "noteSave" | "tell">;
  installCheckMs?: number;
  /** The user's home folder, which the messages write as ~. */
  home?: string;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What this answer would do as things are now, or null when it is not on offer. */
function changeFor(state: SetupState, question: string, answer: string): SetupChange | null {
  if (question === SUPERPOWERS_QUESTION) {
    const target = state.superpowers?.targets.find(({ provider, automatic }) => automatic && answer === `install:${provider}`);
    return target ? { kind: "superpowers", provider: target.provider, command: target.command } : null;
  }
  const skill = state.skills.find((entry) => skillQuestion(entry) === question);
  return skill && answer === "replace" ? { kind: "skill", name: skill.name, folder: skill.folder, was: skill.state } : null;
}

function sameChange(one: SetupChange | null, other: SetupChange): boolean {
  if (one?.kind === "skill" && other.kind === "skill") return one.was === other.was;
  return one?.kind === "superpowers" && other.kind === "superpowers" && one.command === other.command;
}

const skillName = ({ name, folder }: { name: string; folder: string }) => `the skill ${name} in ${folder}`;

function nameOf(change: SetupChange): string {
  return change.kind === "skill" ? `replacing ${skillName(change)}` : `installing superpowers for ${change.provider}`;
}

function questionName(change: SetupChange): string {
  return change.kind === "skill" ? `the question about ${skillName(change)}` : "the superpowers question";
}

export class SetupRequests {
  private readonly deps: SetupRequestsDeps;
  private readonly stopping = new AbortController();
  private readonly working = new Set<Promise<void>>();

  constructor(deps: SetupRequestsDeps) {
    this.deps = deps;
  }

  /** Tells the agent of a change that a stop of the plugin cut off. Never rejects. */
  async resume(): Promise<void> {
    // The next instance has the record by then, and tells of it.
    if (this.stopping.signal.aborted) return;
    const cutOff = this.waiting().filter(({ state }) => state === "running");
    if (cutOff.length === 0) return;
    // All before the first wait: a stop during that wait must find nothing left to save.
    this.deps.agent.saveRequests(this.waiting().filter((entry) => !cutOff.includes(entry)));
    const names = cutOff.map(({ change }) => nameOf(change)).join(" and ");
    await this.track(this.tell(this.deps.agent.atWork(), `The plugin was restarted during ${names}, so it is not known whether that is done.`));
  }

  /** Waits for a change that is being made, and for the message of `resume`. An install goes on by itself, and `resume` tells of it. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.all(this.working);
  }

  /** What still waits for the developer, or is being done. */
  waiting(): readonly SavedRequest[] {
    return this.deps.agent.requests();
  }

  /** Puts a change before the developer. Asking again changes nothing, unless things are different now. */
  ask(state: SetupState, question: string, answer: string): SetupChange {
    const change = changeFor(state, question, answer);
    if (!change) throw new Error("this change is not possible now. Call read_setup again.");
    const before = this.waiting().find((entry) => entry.question === question && entry.answer === answer);
    if (before && (before.state === "running" || sameChange(before.change, change))) return before.change;
    const open = questionsFor(state, []).some((entry) => entry.id === question && entry.open);
    const others = this.waiting().filter((entry) => entry !== before);
    this.deps.agent.saveRequests([...others, { id: randomUUID(), state: "asked", question, answer, open, change }]);
    return change;
  }

  /**
   * The press of a button. Rejects, in words for the user, when the change was not made. For an install it
   * resolves once that has started; the agent hears of the end.
   */
  async answer(id: string, yes: boolean): Promise<void> {
    const request = this.waiting().find((entry) => entry.id === id);
    if (request?.state !== "asked") throw new Error("This was answered already, or the chat has ended.");
    const agentId = this.deps.agent.atWork();
    if (!yes) {
      this.remove(request);
      await this.tell(agentId, `The developer refused ${nameOf(request.change)}. Nothing changed. Offer to leave it as it is, and ask for it again only when they want it.`);
      return;
    }
    if (request.change.kind === "superpowers" && this.waiting().some((entry) => entry.state === "running" && entry.change.kind === "superpowers")) {
      throw new StillInstalling();
    }
    // Before the first wait, so that a second press finds nothing to do.
    this.setState(request, "running");
    await this.track(this.carryOut(request, agentId));
  }

  /** Takes back what was asked for this question, because it has another answer now. False when nothing was asked. */
  withdraw(question: string, answer?: string): boolean {
    const gone = this.askedFor(question, answer);
    if (gone.length > 0) this.deps.agent.saveRequests(this.waiting().filter((entry) => !gone.includes(entry)));
    return gone.length > 0;
  }

  /** The developer answered a question in the form. The agent may wait for the button that is gone now. */
  async answeredInForm(question: string, answer?: string): Promise<void> {
    const agentId = this.deps.agent.atWork();
    const [asked] = this.askedFor(question, answer);
    this.withdraw(question, answer);
    if (question === SUPERPOWERS_QUESTION && answer !== undefined) this.expectSettledSuperpowers();
    if (asked) await this.tell(agentId, `The developer answered ${questionName(asked.change)} in the form.`);
  }

  async savedInForm({ superpowers, copySkills }: FeaturesChange): Promise<void> {
    if (superpowers === "declined") await this.answeredInForm(SUPERPOWERS_QUESTION);
    if (copySkills !== false) return;
    const skills = this.waiting().filter(({ state, change }) => state === "asked" && change.kind === "skill");
    if (skills.length === 0) return;
    this.deps.agent.saveRequests(this.waiting().filter((entry) => !skills.includes(entry)));
    await this.tell(this.deps.agent.atWork(), 'The developer switched off "Copy the plugin\'s skills" in the form, so no skill is replaced.');
  }

  private askedFor(question: string, answer?: string): SavedRequest[] {
    return this.waiting().filter((entry) => (
      entry.state === "asked" && entry.question === question && (answer === undefined || entry.answer === answer)
    ));
  }

  private async carryOut(request: SavedRequest, agentId: string | null): Promise<void> {
    const { change } = request;
    try {
      await this.check(request);
      if (change.kind === "superpowers") {
        const status = await this.deps.setup.installSuperpowers(change.provider);
        this.expectSettledSuperpowers();
        // The button answers now: an install takes longer than Paseo gives a request.
        void this.track(this.followInstall(request, status, agentId));
        return;
      }
      const { state } = await this.deps.setup.installSkill({ name: change.name, folder: change.folder, replace: true });
      if (state !== "installed") throw new Error(`Not done: the skill is ${state} now.`);
    } catch (error) {
      // Nothing was done, and the same press can work later.
      if (error instanceof StillInstalling) this.setState(request, "asked");
      else await this.failed(request, reasonOf(error), agentId);
      throw error;
    }
    await this.done(request, "The old copy is backed up.", agentId);
  }

  /** Whether what the developer read on the button is still what would happen. */
  private async check({ question, answer, open, change }: SavedRequest): Promise<void> {
    const state = await this.deps.setup.look("while-on");
    // One from the form: `answer` has looked at those from the chat.
    const others = state.superpowers?.installs.filter((install) => change.kind === "superpowers" && install.provider !== change.provider);
    if (others?.some((install) => install.state === "running")) throw new StillInstalling();
    const found = questionsFor(state, []).find((entry) => entry.id === question);
    const same = found !== undefined && (found.open || !open) && found.answers.includes(answer)
      && sameChange(changeFor(state, question, answer), change);
    if (!same) throw new Error(["Not done: this changed after the agent asked, or could not be checked.", ...state.problems].join(" "));
  }

  private async followInstall(request: SavedRequest, started: SuperpowersStatus, agentId: string | null): Promise<void> {
    const { change } = request;
    if (change.kind !== "superpowers") return;
    const { signal } = this.stopping;
    let status: SuperpowersStatus | null = started;
    for (;;) {
      const install = status?.installs.find(({ provider }) => provider === change.provider);
      if (status && install?.state === "failed") return this.failed(request, install.reason, agentId);
      if (status && install?.state !== "running") return this.done(request, "Agents that are open get the skills when they start again.", agentId);
      await delay(this.deps.installCheckMs ?? INSTALL_CHECK_MS, undefined, { signal, ref: false }).catch(() => undefined);
      if (signal.aborted) return;
      status = await this.deps.setup.superpowersStatus().catch(() => null);
    }
  }

  private async done(request: SavedRequest, more: string, agentId: string | null): Promise<void> {
    this.remove(request);
    if (this.deps.agent.atWork() === agentId) this.deps.agent.noteSave();
    await this.tell(agentId, `The developer pressed the button, and ${nameOf(request.change)} is done. ${more}`);
  }

  private async failed(request: SavedRequest, reason: string, agentId: string | null): Promise<void> {
    this.remove(request);
    await this.tell(agentId, `The developer pressed the button, but ${nameOf(request.change)} failed: ${reason}\nTell them, and offer to try again or to skip it.`);
  }

  /** An install answers the question for every harness, but not what was asked for the others. */
  private expectSettledSuperpowers(): void {
    const requests = this.waiting();
    if (!requests.some((entry) => entry.open && entry.question === SUPERPOWERS_QUESTION)) return;
    this.deps.agent.saveRequests(requests.map((entry) => (entry.question === SUPERPOWERS_QUESTION ? { ...entry, open: false } : entry)));
  }

  private setState({ id }: SavedRequest, state: SavedRequest["state"]): void {
    this.deps.agent.saveRequests(this.waiting().map((entry) => (entry.id === id ? { ...entry, state } : entry)));
  }

  private remove({ id }: SavedRequest): void {
    this.deps.agent.saveRequests(this.waiting().filter((entry) => entry.id !== id));
  }

  /** Not another agent, which can be at work by now. */
  private async tell(agentId: string | null, text: string): Promise<void> {
    if (agentId !== null) await this.deps.agent.tell(agentId, `${homePath(text, this.deps.home ?? homedir())} ${GO_ON}`);
  }

  private track(work: Promise<void>): Promise<void> {
    const settled = work.catch(() => undefined).finally(() => this.working.delete(settled));
    this.working.add(settled);
    return work;
  }
}
