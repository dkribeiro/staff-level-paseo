// OVERVIEW.md promises that the recorded command lines are sent to no model. Agents read what the tools answer.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { agentSnapshot, reading } from "./fixtures/daemon.ts";
import { claude } from "./fixtures/reports.ts";
import { lightGrepTool, readMarkdownTool, setFirstLineTool } from "./light-grep.ts";
import { PaceSignals } from "./pace.ts";
import { ReviewStore } from "./review-store.ts";
import { reviewDesk } from "./review-tools.ts";
import { SpendScanner } from "./spend.ts";
import { createTools } from "./tools.ts";

const AGENT = "11111111-2222-3333-4444-555555555555";
/** In the arguments of every command below, and nowhere else. */
const ARGUMENT = /zebra/i;
const COMMANDS = [
  "deploy-tool --to zebra-one.example /srv/zebra-two",
  "cd /srv/zebra && STAGE=zebra deploy-tool 'zebra three' | tee zebra.log",
  "cat <<'EOF' > notes.txt\nzebra four\nEOF",
  "bash -c \"deploy-tool zebra-five; echo zebra\"",
  "echo $'zebra\\'s; zebra six' && deploy-tool # zebra seven",
];

test("no tool of the plugin answers with a recorded command line", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "command-lines-"));
  const home = join(root, "home");
  const dataDir = join(root, "data");
  const docs = join(root, "docs");
  const at = new Date().toISOString();
  const write = async (folder: string, name: string, content: string) => {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, name), content);
  };
  await write(dataDir, "prices.json", JSON.stringify({ fetchedAt: at, prices: {} }));
  await write(docs, "guide.md", "<!-- When to read: always. -->\n");
  await write(join(home, ".paseo", "agents", "project"), `${AGENT}.json`, JSON.stringify({
    id: AGENT, provider: "claude", title: "work", lastActivityAt: at, persistence: { provider: "claude", sessionId: "s" },
  }));
  await write(join(home, ".claude", "projects", "project"), "s.jsonl", COMMANDS.map((command, index) => `${JSON.stringify({
    type: "assistant",
    timestamp: at,
    message: {
      id: `m${index}`, model: "model-a", usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: "tool_use", id: `t${index}`, name: "Bash", input: { command } }],
    },
  })}\n`).join(""));

  const spend = new SpendScanner({ home, dataDir, env: {} });
  t.after(async () => {
    spend.close();
    await rm(root, { recursive: true });
  });
  await spend.start();
  while (!spend.scanned()) await sleep(5);
  const { commandLines } = await spend.report(1);
  assert.equal(commandLines.filter(({ name }) => ARGUMENT.test(name)).length, COMMANDS.length, "the lines are recorded");

  const usage = async () => ({ fetchedAt: at, providers: [reading(claude)] });
  const agent = agentSnapshot(AGENT);
  const signals = new PaceSignals({
    usage, ownUsage: async () => [reading(claude)], running: async () => [agent], agent: async () => agent,
  }, spend);
  const desk = reviewDesk();
  const session = desk.open({
    files: [{ path: join(docs, "guide.md"), root: docs, modifiedAt: Date.now() }],
    usage: await spend.usage(), inventory: [], store: new ReviewStore(dataDir), home, now: Date.now,
  });
  // Its tools answer only the agent of the run.
  session.setAgent(AGENT);
  const queued = async () => "Queued.";
  // The same list as in index.server.ts.
  const tools = [
    ...createTools({
      automation: { usage, usedBy: async () => ({}), pacingEnabled: () => true, requestCompact: queued, requestHandOff: queued },
      spend,
      signals,
    }),
    lightGrepTool(),
    readMarkdownTool({ read: async () => "text" }),
    setFirstLineTool({ set: async () => "Written." }),
    ...desk.tools,
  ];
  const inputs: Record<string, unknown> = {
    get_provider_usage: {},
    get_spare_capacity: {},
    get_front_cost: { agentId: AGENT },
    get_pace_signals: { detail: true },
    compact_self: { focus: "f" },
    hand_off_self: { provider: "p/m", note: "n" },
    light_grep: { folder: docs },
    read_markdown_file: { path: "guide.md" },
    set_first_line: { path: "guide.md", text: "always" },
    list_review_material: {},
    read_review_file: { path: join(docs, "guide.md") },
    read_usage: {},
    submit_proposal: {
      kind: "new-tool", target: "deploy", title: "t", why: "w", change: "c", evidence: ["usage:command:deploy-tool"],
    },
  };
  assert.deepEqual(tools.map(({ name }) => name).sort(), Object.keys(inputs).sort(), "every tool is asked");
  const answers = new Map<string, string>();
  for (const { name, run } of tools) answers.set(name, JSON.stringify(await run(inputs[name], AGENT)));
  for (const [name, answer] of answers) assert.doesNotMatch(answer, ARGUMENT, name);
  assert.match(answers.get("list_review_material")!, /guide\.md/, "the review tools did answer");
  assert.match(answers.get("read_usage")!, /usage:command:deploy-tool/, "names and counts are there");
});
