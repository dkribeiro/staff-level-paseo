// The answers of the setup form that the chat beside it can ask for too. Each is saved first; then the
// chat's button for the same question goes away.
import type { Features, FeaturesChange, SkillStatus, SuperpowersStatus } from "../shared/features.ts";
import { skillQuestion, SUPERPOWERS_QUESTION } from "./setup-questions.ts";
import type { SetupRequests } from "./setup-requests.ts";
import type { Setup } from "./setup.ts";
import type { SkillInstaller } from "./skills.ts";

interface SetupFormDeps {
  setup: Pick<Setup, "save" | "skip" | "installSkill" | "installSuperpowers">;
  skills: Pick<SkillInstaller, "keep">;
  requests: Pick<SetupRequests, "savedInForm" | "answeredInForm">;
}

export function setupForm({ setup, skills, requests }: SetupFormDeps) {
  return {
    async save(change: FeaturesChange): Promise<Features> {
      const saved = await setup.save(change);
      await requests.savedInForm(change);
      return saved;
    },
    async skip({ question }: { question: string }): Promise<Features> {
      const saved = await setup.skip(question);
      await requests.answeredInForm(question);
      return saved;
    },
    async installSkill(request: Parameters<Setup["installSkill"]>[0]): Promise<SkillStatus> {
      const status = await setup.installSkill(request);
      await requests.answeredInForm(skillQuestion(request));
      return status;
    },
    async keepSkill(request: { name: string; folder: string }): Promise<SkillStatus> {
      const status = await skills.keep(request);
      await requests.answeredInForm(skillQuestion(request));
      return status;
    },
    async installSuperpowers({ provider }: { provider: string }): Promise<SuperpowersStatus> {
      const status = await setup.installSuperpowers(provider);
      await requests.answeredInForm(SUPERPOWERS_QUESTION, `install:${provider}`);
      return status;
    },
  };
}
