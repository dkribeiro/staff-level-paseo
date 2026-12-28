// The contract between the server modules and the screens: settings, setup and the weekly review.
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** The model of the plugin's own agents. Null until the user picks one: those jobs do not run. */
export const helperSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  effort: z.string().default(""),
});

export const featuresSchema = z.object({
  helper: helperSchema.nullable(),
  /** The folders are the ones the user picked for first-line comments. */
  lightGrep: z.object({ enabled: z.boolean(), folders: z.array(z.string()) }),
  review: z.object({ enabled: z.boolean(), lastRunAt: z.string().nullable() }),
  /** Items never proposed for deletion, as "skill:<name>" or "tool:<name>". */
  keep: z.array(z.string()),
  superpowers: z.enum(["ask", "declined", "installed"]),
  /** Whether a new agent without a model is refused. */
  requireModel: z.boolean().default(true),
  /** Whether the plugin copies its missing skills by itself, and asks about copies that differ. */
  copySkills: z.boolean().default(true),
  /** When no setup question was open any more. Until then each start of the plugin sends the setup notice. */
  setupCompletedAt: z.string().nullable().default(null),
  /** The setup questions, by id, that the user answered or skipped where no other choice here shows it. */
  settledQuestions: z.array(z.string()).default([]),
  installedAt: z.string(),
  /** The places, as "<folder>/<name>", that the first copy of the skills is done with; null once it is done with all. */
  settledSkills: z.array(z.string()).nullable().default(null),
});

/** The weekly review is on, but runs only with a helper: choosing that model is the yes that starts it. */
export function defaultFeatures(installedAt: string): Features {
  return {
    helper: null,
    lightGrep: { enabled: false, folders: [] },
    review: { enabled: true, lastRunAt: null },
    keep: [],
    superpowers: "ask",
    requireModel: true,
    copySkills: true,
    setupCompletedAt: null,
    settledQuestions: [],
    installedAt,
    settledSkills: [],
  };
}

export const skillStatusSchema = z.object({
  name: z.string(),
  /** The skills folder it belongs in, without the skill's own name. */
  folder: z.string(),
  state: z.enum(["missing", "installed", "outdated", "changed", "foreign"]),
  /** The user chose Keep for what is there now; no question to ask until it, or the bundled skill, changes. */
  kept: z.boolean(),
});

export const superpowersSchema = z.object({
  installed: z.boolean(),
  foundIn: z.array(z.string()),
  targets: z.array(z.object({ provider: z.string(), command: z.string(), automatic: z.boolean() })),
  /** Harnesses on this machine that could not be checked, with why. `installed` is false while there is one. */
  unchecked: z.array(z.object({ provider: z.string(), reason: z.string() })),
  /** Installs started since the plugin loaded. `reason` is "" unless the install failed. */
  installs: z.array(z.object({ provider: z.string(), state: z.enum(["running", "done", "failed"]), reason: z.string() })),
});

export const firstLinesSchema = z.object({
  folder: z.string(),
  /** False for a folder outside Git: an edit there cannot be undone, so first lines are not offered. */
  git: z.boolean(),
  total: z.number(),
  missing: z.number(),
  running: z.boolean(),
  /** Why the last run ended early, until the next one. */
  error: z.string().nullable(),
});

export const proposalSchema = z.object({
  id: z.string(),
  kind: z.enum(["new-tool", "change-tool", "new-skill", "change-skill", "delete-tool", "delete-skill"]),
  target: z.string(),
  title: z.string(),
  why: z.string(),
  change: z.string(),
  evidence: z.array(z.string()),
  createdAt: z.string(),
  state: z.enum(["open", "accepted", "rejected", "kept"]),
  agentId: z.string().nullable(),
});

export const helperSupportSchema = z.object({
  provider: z.string(),
  /**
   * What the plugin's own agents could do there without asking, or why they cannot work there. Null when
   * they are limited to the plugin's tools.
   */
  note: z.string().nullable(),
});

/** A saved schedule that starts a new agent without a model, which this plugin refuses. */
export const scheduleWithoutModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  paused: z.boolean(),
  nextRunAt: z.string().nullable(),
  /** The models of its provider. Empty when they could not be read. */
  models: z.array(z.object({ id: z.string(), label: z.string() })),
  /** What sets its model by hand, with <model> to fill in. */
  command: z.string(),
});

/** What a button by the setup chat does: only the developer can press it. */
export const setupChangeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("skill"),
    name: z.string(),
    folder: z.string(),
    /** What was there when the agent asked. */
    was: skillStatusSchema.shape.state,
  }),
  z.object({ kind: z.literal("superpowers"), provider: z.string(), command: z.string() }),
]);

/** The names of the buttons, which the setup agent also tells the developer. */
export const CHANGE_LABELS: Record<SetupChange["kind"], string> = {
  skill: "Replace the skill",
  superpowers: "Install superpowers",
};

/** A change that the setup agent asked for. */
export const setupRequestSchema = z.object({
  id: z.string(),
  state: z.enum(["asked", "running"]),
  change: setupChangeSchema,
});

/** The agent that asks the setup questions in a chat: the one at work, else the last one. */
export const setupAgentSchema = z.object({
  agentId: z.string(),
  state: z.enum(["active", "finished", "ended", "failed"]),
  /** Why it ended, for the user. Null while it works, and when it finished. */
  message: z.string().nullable(),
  /** Grows with each choice the agent saves, so that the form knows when to read again. */
  saves: z.number(),
  /** What waits for a button of the developer's. */
  requests: z.array(setupRequestSchema),
});

export const setupSnapshotSchema = z.object({
  features: featuresSchema,
  /** The setup questions without an answer. */
  open: z.array(z.object({ id: z.string(), title: z.string() })),
  schedules: z.array(scheduleWithoutModelSchema),
  /** Each provider in Paseo, to show before the helper is chosen. Empty when the check failed; `problems` says why. */
  helperSupport: z.array(helperSupportSchema),
  skills: z.array(skillStatusSchema),
  /** Null when the check failed; `problems` says why. */
  superpowers: superpowersSchema.nullable(),
  /** What the superpowers skills are good for, to show beside the question. */
  superpowersBenefits: z.string(),
  /** The texts that the plugin adds to agents. */
  rules: z.array(z.string()),
  /** While light grep is on: one entry for each Paseo project and picked folder that could be read. */
  firstLines: z.array(firstLinesSchema),
  /** The user's home folder, which the screen writes as ~. */
  home: z.string(),
  problems: z.array(z.string()),
});

/** Only what the user sets. The server owns the rest. */
export const featuresChangeSchema = z.object({
  helper: helperSchema.nullable(),
  lightGrep: featuresSchema.shape.lightGrep,
  review: featuresSchema.shape.review.pick({ enabled: true }),
  superpowers: featuresSchema.shape.superpowers,
  // Without the default: a change that leaves these out must not switch them on.
  requireModel: z.boolean(),
  copySkills: z.boolean(),
}).partial();

export const reviewSnapshotSchema = z.object({
  proposals: z.array(proposalSchema),
  lastRunAt: z.string().nullable(),
  running: z.boolean(),
  /** Why the last run failed, or why a review cannot run now. */
  error: z.string().nullable(),
  /** Whether the agent that Accept starts asks before it changes anything. */
  acceptAsks: z.boolean(),
  /** Sentences for the user: known limits, what was left out, why the review agent is skipped. */
  notes: z.array(z.string()),
});

export const readSetupRpc = defineRpc({
  name: "staff-level-paseo.setup.read",
  input: z.object({}),
  output: setupSnapshotSchema,
});

export const saveSetupRpc = defineRpc({
  name: "staff-level-paseo.setup.save",
  input: featuresChangeSchema,
  output: featuresSchema,
});

/** Leaves one open question as it is. */
export const skipQuestionRpc = defineRpc({
  name: "staff-level-paseo.setup.skip",
  input: z.object({ question: z.string() }),
  output: featuresSchema,
});

/** Leaves every open question as it is, and ends the setup and its agent. */
export const skipRestRpc = defineRpc({
  name: "staff-level-paseo.setup.skip-rest",
  input: z.object({}),
  output: featuresSchema,
});

export const setScheduleModelRpc = defineRpc({
  name: "staff-level-paseo.schedules.set-model",
  input: z.object({ id: z.string(), model: z.string().min(1) }),
  output: z.object({}),
});

export const readSetupAgentRpc = defineRpc({
  name: "staff-level-paseo.setup.agent.read",
  input: z.object({}),
  output: setupAgentSchema.nullable(),
});

/** Starts the agent, or gives the one that is at work. */
export const startSetupAgentRpc = defineRpc({
  name: "staff-level-paseo.setup.agent.start",
  input: helperSchema,
  output: setupAgentSchema,
});

export const endSetupAgentRpc = defineRpc({
  name: "staff-level-paseo.setup.agent.end",
  input: z.object({}),
  output: setupAgentSchema.nullable(),
});

/** The developer's press of a button by the setup chat. Rejects when the change was not made. */
export const answerSetupRequestRpc = defineRpc({
  name: "staff-level-paseo.setup.agent.answer",
  input: z.object({ id: z.string(), yes: z.boolean() }),
  output: setupAgentSchema.nullable(),
});

export const installSkillRpc = defineRpc({
  name: "staff-level-paseo.skills.install",
  input: z.object({ name: z.string(), folder: z.string(), replace: z.boolean() }),
  output: skillStatusSchema,
});

/** Records that the user keeps their own version of a skill, so that the screen stops asking. */
export const keepSkillRpc = defineRpc({
  name: "staff-level-paseo.skills.keep",
  input: z.object({ name: z.string(), folder: z.string() }),
  output: skillStatusSchema,
});

export const installSuperpowersRpc = defineRpc({
  name: "staff-level-paseo.superpowers.install",
  input: z.object({ provider: z.string() }),
  output: superpowersSchema,
});

export const writeFirstLinesRpc = defineRpc({
  name: "staff-level-paseo.first-lines.write",
  input: z.object({ folder: z.string() }),
  output: firstLinesSchema,
});

export const readReviewRpc = defineRpc({
  name: "staff-level-paseo.review.read",
  input: z.object({}),
  output: reviewSnapshotSchema,
});

export const runReviewRpc = defineRpc({
  name: "staff-level-paseo.review.run",
  input: z.object({}),
  output: reviewSnapshotSchema,
});

export const answerProposalRpc = defineRpc({
  name: "staff-level-paseo.review.answer",
  input: z.object({ id: z.string(), answer: z.enum(["accept", "reject", "keep"]) }),
  output: reviewSnapshotSchema,
});

export const removeKeepRpc = defineRpc({
  name: "staff-level-paseo.keep.remove",
  input: z.object({ item: z.string() }),
  output: featuresSchema,
});

export type Helper = z.output<typeof helperSchema>;
export type Features = z.output<typeof featuresSchema>;
export type FeaturesChange = z.output<typeof featuresChangeSchema>;
export type HelperSupport = z.output<typeof helperSupportSchema>;
export type SkillStatus = z.output<typeof skillStatusSchema>;
export type SuperpowersStatus = z.output<typeof superpowersSchema>;
export type FirstLinesStatus = z.output<typeof firstLinesSchema>;
export type Proposal = z.output<typeof proposalSchema>;
export type ProposalAnswer = z.output<typeof answerProposalRpc.input>["answer"];
export type ScheduleWithoutModel = z.output<typeof scheduleWithoutModelSchema>;
export type SetupChange = z.output<typeof setupChangeSchema>;
export type SetupRequest = z.output<typeof setupRequestSchema>;
export type SetupAgentStatus = z.output<typeof setupAgentSchema>;
export type SetupSnapshot = z.output<typeof setupSnapshotSchema>;
export type ReviewSnapshot = z.output<typeof reviewSnapshotSchema>;

/** `text`, a path or a sentence with paths, with the home folder written as ~. */
export function homePath(text: string, home: string): string {
  if (!home) return text;
  const literal = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`${literal}(?=[\\\\/\\s]|$)`, "g"), "~");
}
