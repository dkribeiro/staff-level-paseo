import { createPaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { homedir } from "node:os";
import { join } from "node:path";
import { agentHooks } from "./server/agent-hooks";
import { UsageAutomation } from "./server/automation";
import { daemonClient, PaseoDaemon } from "./server/daemon";
import { copyOldData, dataDir } from "./server/data-dir";
import { FeaturesStore } from "./server/features";
import { FirstLines } from "./server/first-lines";
import { StateFile } from "./server/guard-state";
import { installedProviders, screenProviders } from "./server/installed";
import { isInside, LIGHT_GREP_INSTRUCTIONS, lightGrepLaunch, lightGrepTool, readMarkdownTool, setFirstLineTool } from "./server/light-grep";
import { UsageMcpServer } from "./server/mcp";
import { OldPlugin } from "./server/old-plugin";
import { archiveLeftBehind } from "./server/own-agent";
import { PaceSignals } from "./server/pace";
import { oldPluginRunning, pluginDir } from "./server/plugin-dir";
import { WeeklyReview } from "./server/review";
import { helperSupport } from "./server/review-limited-agent";
import { EVIDENCE_RULE } from "./server/rules";
import { Setup } from "./server/setup";
import { SetupAgent } from "./server/setup-agent";
import { setupForm } from "./server/setup-form";
import { listedProviders } from "./server/setup-questions";
import { SetupRequests } from "./server/setup-requests";
import { setupTools } from "./server/setup-tools";
import { Sidecar } from "./server/sidecar";
import { SkillInstaller, skillTargets } from "./server/skills";
import { SpendScanner } from "./server/spend";
import { Startup } from "./server/startup";
import { runCommand, Superpowers, SUPERPOWERS_BENEFITS } from "./server/superpowers";
import { withTimeLimit } from "./server/time-limit";
import { createTokenSource } from "./server/token-source";
import { createTools } from "./server/tools";
import { turnItems } from "./server/turn-items";
import { readAutomationRpc, saveAutomationRpc } from "./shared/automation";
import {
  answerProposalRpc,
  answerSetupRequestRpc,
  endSetupAgentRpc,
  installSkillRpc,
  installSuperpowersRpc,
  keepSkillRpc,
  readReviewRpc,
  readSetupAgentRpc,
  readSetupRpc,
  removeKeepRpc,
  runReviewRpc,
  saveSetupRpc,
  setScheduleModelRpc,
  skipQuestionRpc,
  skipRestRpc,
  startSetupAgentRpc,
  writeFirstLinesRpc,
} from "./shared/features";
import { modelName } from "./shared/model-name";
import { readSpendRpc, readTokenSummaryRpc } from "./shared/spend";
import { installedProvidersRpc, providerEntriesRpc } from "./shared/usage";

const SETUP_SCREEN = "setup";
const REVIEW_SCREEN = "review";
const LEFT_BEHIND_WAIT_MS = 5_000;

export default function contribute(server: PluginServerContext) {
  const startedAt = Date.now();
  const directory = dataDir();
  const client = daemonClient();
  const daemon = new PaseoDaemon(client);
  const paseo = createPaseoApi(client);
  const old = new OldPlugin({ isRunning: () => oldPluginRunning(daemon) });
  const features = new FeaturesStore(directory);
  const spend = new SpendScanner({ dataDir: directory });
  const automation = new UsageAutomation({
    daemon,
    state: new StateFile(join(directory, "automation.json")),
    recordEvent: (kind, agentId, provider, detail) => spend.recordEvent(kind, agentId, provider, detail),
    async notify(agentId, title, body) {
      await server.notifications.send({ title, body, key: `limit-retry:${agentId}`, open: { type: "agent", agentId } });
    },
    standBack: () => old.running(),
    serviceFailures: () => [usageMcp.failure(), spend.failure()].filter((failure) => failure !== null),
  });
  const skills = new SkillInstaller({
    bundleDir: async () => join(await pluginDir(daemon), "skills"),
    targets: skillTargets(homedir(), process.env),
    dataDir: directory,
  });
  const review = new WeeklyReview({
    paseo,
    spend,
    features,
    dataDir: directory,
    skills,
    async notify(title, body) {
      await server.notifications.send({ title, body, key: "weekly-review", open: { type: "screen", screenId: REVIEW_SCREEN } });
    },
  });
  const firstLines = new FirstLines({ paseo, features });
  const providers = async () => listedProviders((await paseo.providers.snapshot()).entries);
  const setup = new Setup({
    features,
    skills,
    superpowers: new Superpowers({ home: homedir(), run: runCommand }),
    superpowersBenefits: SUPERPOWERS_BENEFITS,
    home: homedir(),
    firstLines,
    async projects() {
      const { projects } = await paseo.projects.list();
      // Paseo also makes a project of the review agent's empty folder, which is in the data folder.
      return projects.map(({ projectRootPath }) => projectRootPath).filter((folder) => !isInside(directory, folder));
    },
    helperSupport: () => helperSupport(paseo),
    providers,
    schedules: daemon,
    async notify(text) {
      await server.notifications.send({
        title: "Set up Staff Level Paseo",
        body: text,
        key: "setup",
        open: { type: "screen", screenId: SETUP_SCREEN },
      });
    },
  });
  const setupAgent = new SetupAgent({
    paseo,
    dataDir: directory,
    completed: async () => (await features.read()).setupCompletedAt !== null,
    providers,
  });
  const setupRequests = new SetupRequests({ setup, agent: setupAgent });
  const form = setupForm({ setup, skills, requests: setupRequests });
  const tools = [
    ...createTools({ automation, spend, signals: new PaceSignals(automation, spend) }),
    lightGrepTool(),
    readMarkdownTool(firstLines),
    setFirstLineTool(firstLines),
    ...review.tools(),
    ...setupTools({ setup, skills, requests: setupRequests, firstLines, benefits: SUPERPOWERS_BENEFITS, agent: setupAgent }),
  ];
  const usageMcp: UsageMcpServer = new UsageMcpServer(tools, () => automation.pacingEnabled(), {
    lightGrep: LIGHT_GREP_INSTRUCTIONS,
  });

  const sidecar = new Sidecar({ paseo, spend });

  const startup = new Startup({
    old,
    // Nothing may write to the data folder before the old plugin's data is in it.
    async prepare() {
      await copyOldData();
      await setupAgent.load();
      // Before this process starts agents of its own. When it takes long, it goes on beside the rest.
      await withTimeLimit(archiveLeftBehind(paseo, startedAt, setupAgent.atWork()), LEFT_BEHIND_WAIT_MS).catch(() => undefined);
      await setup.start();
      await automation.start();
      void setupRequests.resume();
      // These log their own failures and try again.
      void usageMcp.start();
      void spend.start();
      review.start();
    },
  });

  const hooks = agentHooks({
    automation,
    features,
    tools,
    mcp: usageMcp,
    lightGrep: {
      instructions: LIGHT_GREP_INSTRUCTIONS,
      launch: (request, { enabled }) => lightGrepLaunch(request, {
        enabled, subagentRule: EVIDENCE_RULE, pluginDir: () => pluginDir(daemon), dataDir: directory,
      }),
    },
    active: () => startup.active(),
  });
  server.addHook("agent.create.before", ({ request }, { paseo: host }) => (
    hooks.create(request, (provider, options) => host.providers.listModels(provider, options))
  ));
  server.addHook("agent.open.before", ({ request }) => hooks.open(request));
  server.addHook("agent.turn.before", async (event) => {
    if (!(await startup.active())) return;
    await Promise.all([
      setupAgent.onTurnStarted(event.agent.id),
      automation.onTurnStarted(event.agent.id, event.turnId),
      sidecar.onTurnStarted(event.agent, event.turnId),
    ]);
  });
  server.addHook("agent.turn.after", async (event, context) => {
    if (!(await startup.active())) return;
    const { agent, turnId, outcome } = event;
    if (outcome.kind === "canceled") firstLines.onTurnCanceled(agent.id);
    const recorded = Promise.all([sidecar.onTurnEnded(agent, turnId, outcome), setupAgent.onTurnEnded(agent.id, outcome)]);
    const timeline = await turnItems((query) => context.paseo.agents.ref(agent.id).timeline.refetch(query), turnId);
    await Promise.all([automation.onTurnEnded(agent.id, agent.provider, turnId, outcome, timeline), recorded]);
  });

  server.registerUsageSource(createTokenSource({
    active: () => startup.active(),
    scanned: () => spend.scanned(),
    firstScan: () => spend.firstScan(),
    failure: () => spend.failure(),
    summary: () => spend.tokenSummary(),
    waiting: async () => (await automation.stoppedAgents()).length,
    modelName: async (id) => modelName((await paseo.providers.snapshot()).entries, id),
  }));

  /** While the plugin waits, its screens get the reason instead of an answer. */
  const whenActive = <Input, Output>(answer: (input: Input) => Output | Promise<Output>) => async (input: Input) => {
    await startup.requireActive();
    return answer(input);
  };
  server.handle(installedProvidersRpc, async (_input, context) => [...await installedProviders(context.paseo)]);
  server.handle(providerEntriesRpc, (_input, context) => screenProviders(context.paseo));
  server.handle(readTokenSummaryRpc, whenActive(() => spend.tokenSummary()));
  server.handle(readSpendRpc, whenActive(({ days }) => spend.report(days)));
  server.handle(readAutomationRpc, whenActive(() => automation.snapshot()));
  server.handle(saveAutomationRpc, whenActive(({ config }) => automation.saveConfig(config)));
  server.handle(readSetupRpc, whenActive(() => setup.read()));
  server.handle(saveSetupRpc, whenActive(form.save));
  server.handle(skipQuestionRpc, whenActive(form.skip));
  server.handle(skipRestRpc, whenActive(async () => {
    const saved = await setup.skipRest();
    await setupAgent.end("finished");
    return saved;
  }));
  server.handle(setScheduleModelRpc, whenActive(async ({ id, model }) => {
    await setup.setScheduleModel(id, model);
    return {};
  }));
  server.handle(readSetupAgentRpc, whenActive(() => setupAgent.read()));
  server.handle(startSetupAgentRpc, whenActive((choice) => setupAgent.start(choice)));
  server.handle(endSetupAgentRpc, whenActive(() => setupAgent.end("closed")));
  server.handle(answerSetupRequestRpc, whenActive(async ({ id, yes }) => {
    await setupRequests.answer(id, yes);
    return setupAgent.read();
  }));
  server.handle(installSkillRpc, whenActive(form.installSkill));
  server.handle(keepSkillRpc, whenActive(form.keepSkill));
  server.handle(installSuperpowersRpc, whenActive(form.installSuperpowers));
  server.handle(writeFirstLinesRpc, whenActive(({ folder }) => firstLines.write(folder)));
  server.handle(readReviewRpc, whenActive(() => review.read()));
  server.handle(runReviewRpc, whenActive(() => review.run()));
  server.handle(answerProposalRpc, whenActive(({ id, answer }) => review.answer(id, answer)));
  server.handle(removeKeepRpc, whenActive(({ item }) => setup.removeKeep(item)));

  void startup.start();
  return async () => {
    startup.stop();
    setup.stop();
    sidecar.stop();
    // First: they need the connection to Paseo for their agents, and the guard closes it when it stops.
    await Promise.all([review.stop(), firstLines.stop(), setupRequests.stop().then(() => setupAgent.stop())]);
    // The guard's last tick can still record events, so the spend store closes after it.
    const guardStopped = automation.stop().finally(() => spend.close());
    await Promise.all([usageMcp.stop(), guardStopped]);
  };
}
