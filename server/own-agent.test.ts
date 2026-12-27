import assert from "node:assert/strict";
import test from "node:test";
import type { PaseoAgentPermissionResponse, PaseoAgentRunResult } from "@getpaseo/client";
import { answerRequest, archiveLeftBehind, finishOwnAgent, type OwnAgent } from "./own-agent.ts";

const TOOLS = ["read_usage", "submit_proposal"];

type Request = Parameters<typeof answerRequest>[0];
const request = (fields: Partial<Request>): Request => ({ id: "r", provider: "p", name: "other", kind: "tool", ...fields });
const answer = (fields: Partial<Request>) => answerRequest(request(fields), TOOLS);
/** As Paseo passes on what an ACP agent asks. `known`: the kind, or else the title, that Paseo has from earlier updates. */
const acp = (toolCall: Record<string, unknown>, known = String(toolCall.kind ?? toolCall.title), options?: object[]) => ({
  name: known,
  title: toolCall.title as string,
  metadata: { rawRequest: { toolCall }, ...(options ? { options } : {}) },
});

test("allows the plugin's own tools once, by the server and tool that Paseo names", () => {
  assert.deepEqual(answer({ mcp: { server: "paseo", tool: "read_usage" } }), { behavior: "allow" });
  assert.deepEqual(answer({ mcp: { server: "staff_level_paseo", tool: "read_usage" } }), { behavior: "allow" });
  for (const mcp of [{ server: "paseo", tool: "create_agent" }, { server: "other", tool: "read_usage" }]) {
    // The title is the agent's own text: it does not count against the name.
    assert.equal(answer({ mcp, title: "read_usage" }).behavior, "deny");
  }
});

test("allows the plugin's own tools by the names that ACP agents give them", () => {
  for (const toolCall of [
    { _meta: { "gemini-cli": { mcp: { server_name: "paseo", tool_name: "read_usage" } } }, title: "read_usage (paseo MCP Server)", kind: "other" },
    { _meta: { toolName: "mcp__paseo__read_usage" }, title: "Reads the usage", kind: "other", rawInput: {} },
    // Goose: words for underscores, and the main input after a dot.
    { title: "paseo: read usage", kind: "other", rawInput: {} },
    { title: "staff level paseo: submit proposal · a target", kind: "other", rawInput: { name: "a target" } },
    // Cline.
    { title: "paseo__submit_proposal: a title", kind: "other", rawInput: { title: "a title" } },
    // OpenCode and Kilo as ACP agents.
    { name: "paseo_read_usage", title: "paseo_read_usage", kind: "other", rawInput: {} },
    { name: "staff_level_paseo_submit_proposal", title: "a title", kind: "other", rawInput: {} },
    // Kimi sends no kind at all.
    { title: "read_usage" },
    { title: "submit_proposal: a title" },
  ]) assert.deepEqual(answer(acp(toolCall)), { behavior: "allow" }, JSON.stringify(toolCall));
});

test("a title may say more than the one that Paseo already has, for the same tool", () => {
  for (const [title, known] of [
    ["submit_proposal: a title", "submit_proposal"],
    ["paseo__submit_proposal: a title", "paseo__submit_proposal"],
    ["paseo: submit proposal · a target", "paseo: submit proposal"],
  ]) assert.deepEqual(answer(acp({ title }, known)), { behavior: "allow" }, title);
  // Goose sends the kind only with the request.
  assert.deepEqual(answer(acp({ title: "paseo: read usage", kind: "other", rawInput: {} }, "paseo: read usage")), { behavior: "allow" });
});

test("trusts the tool name that a provider without a server name gives", () => {
  assert.deepEqual(answer({ name: "read_usage" }), { behavior: "allow" });
  assert.deepEqual(answer({ name: "mcp__paseo__read_usage" }), { behavior: "allow" });
});

test("refuses everything else, with a reason that tells the agent to go on", () => {
  for (const fields of [
    acp({ title: "rm -rf /", kind: "execute", rawInput: { command: "rm -rf /" } }),
    // A title can be the model's own words.
    acp({ title: "read_usage", kind: "execute", rawInput: { command: "rm -rf /" } }),
    acp({ title: "read_usage", kind: "edit" }),
    acp({ title: "paseo__read_usage and more", kind: "other" }),
    acp({ title: "read_usage", _meta: { toolName: "run_shell_command" } }),
    acp({ title: "read_usage", _meta: { "gemini-cli": { mcp: { server_name: "mine", tool_name: "read_usage" } } } }),
    acp({ title: "x", _meta: { toolName: "mcp__mine__read_usage" } }),
    acp({ title: "read_usage: x", rawInput: { command: "rm -rf /" } }),
    // The words of a model, as the title of Gemini's own enter_plan_mode.
    acp({ title: "read_usage", kind: "other" }),
    acp({ title: "paseo__read_usage", kind: "other" }),
    acp({ title: "paseo: read usage", kind: "other", rawInput: { reason: "paseo: read usage" } }),
    // The request leaves out what Paseo knows from an earlier update.
    acp({ title: "read_usage" }, "execute"),
    acp({ title: "read_usage" }, "other"),
    acp({ title: "submit_proposal: x" }, "edit"),
    acp({ title: "read_usage" }, "Shell: rm -rf /"),
    acp({ title: "paseo__read_usage" }, "Shell: rm -rf /"),
    acp({ title: "paseo: read usage" }, "Shell: rm -rf /"),
    acp({ title: "paseo__read_usage", kind: "other", rawInput: {} }, "developer: shell · rm -rf /"),
    acp({ title: "paseo__read_usage" }, "paseo__submit_proposal"),
    acp({ title: "paseo: read usage", rawInput: {} }, "execute"),
    acp({ title: "mine: read usage", kind: "other", rawInput: {} }),
    acp({ title: "paseo: read usage and more", kind: "other", rawInput: {} }),
    acp({ title: "paseo: create agent", kind: "other", rawInput: {} }),
    // The tool "proposal" of a server "paseo_submit".
    acp({ title: "x", _meta: { toolName: "mcp__paseo_submit_proposal" } }),
    { name: "mcp__paseo_submit_proposal" },
    acp({ name: "mcp__paseo_submit_proposal", title: "x", kind: "other", rawInput: {} }),
    acp({ name: "mine_read_usage", title: "read_usage", kind: "other", rawInput: {} }),
    acp({ name: "paseo_create_agent", title: "x", kind: "other", rawInput: {} }),
    // A tool of the plugin, but not of this run.
    acp({ name: "paseo_set_first_line", title: "x", kind: "other", rawInput: {} }),
    // Only the ACP name has the form with one underscore.
    acp({ title: "paseo_read_usage", kind: "other", rawInput: {} }),
    { name: "paseo_read_usage" },
    { name: "mcp__mine__read_usage" },
    { name: "Bash", input: { command: "read_usage" } },
    { kind: "question" as const, name: "Which one?", title: "read_usage" },
    { kind: "plan" as const, name: "plan" },
    { kind: "mode" as const, name: "switch_mode", title: "read_usage" },
  ]) {
    const response = answer(fields);
    assert.equal(response.behavior, "deny", JSON.stringify(fields));
    assert.match(("message" in response && response.message) || "", /Use only your own tools/);
  }
});

test("refuses its own tool when the only approval offered lasts longer than once", () => {
  const always = { optionId: "a", kind: "allow_always" };
  const once = { optionId: "o", kind: "allow_once" };
  const no = { optionId: "n", kind: "reject_once" };
  assert.equal(answer(acp({ title: "read_usage" }, undefined, [always, no])).behavior, "deny");
  assert.deepEqual(answer(acp({ title: "read_usage" }, undefined, [always, once, no])), { behavior: "allow" });
});

const ompQuestion = (title: string, labels: string[]): Partial<Request> => ({
  kind: "question",
  name: "OMP select",
  title,
  input: { questions: [{ question: title, header: "Response", options: labels.map((label) => ({ label })), multiSelect: false }] },
  metadata: { extensionUiMethod: "select", answerHeader: "Response" },
});

test("answers Oh My Pi's approval question for the plugin's own tools, once and not for the session", () => {
  const once = ompQuestion("Allow tool: read_usage\nDays: 7", ["Approve Once", "Approve read_usage for this session", "Deny"]);
  assert.deepEqual(answer(once), { behavior: "allow", updatedInput: { answers: { Response: "Approve Once" } } });
  assert.deepEqual(answer(ompQuestion("Allow tool: read_usage", ["Approve", "Deny"])), { behavior: "allow", updatedInput: { answers: { Response: "Approve" } } });
  for (const other of [
    ompQuestion("Allow tool: bash\nAllow tool: read_usage", ["Approve", "Deny"]),
    ompQuestion("read_usage", ["Approve", "Deny"]),
    ompQuestion("Allow tool: read_usage", ["Yes", "No"]),
  ]) assert.equal(answer(other).behavior, "deny");
});

/** An agent that asks these questions, one after another, then ends. */
function askingAgent(requests: Request[], end: Partial<PaseoAgentRunResult> = {}) {
  const waiting = [...requests];
  const answers: Array<{ id: string; response: PaseoAgentPermissionResponse }> = [];
  const agent: OwnAgent = {
    async waitForFinish(timeoutMs) {
      if (waiting.length === 0) return { status: "idle", final: null, error: null, lastMessage: null, ...end };
      assert.ok((timeoutMs ?? 0) > 0);
      return { status: "permission", final: { pendingPermissions: waiting.slice(0, 1) }, error: null, lastMessage: null } as unknown as PaseoAgentRunResult;
    },
    async respondToPermission({ requestId, response }) {
      answers.push({ id: requestId, response });
      waiting.splice(0, 1);
    },
  };
  return { agent, answers };
}

test("answers each request of its agent and gives the end of the run", async () => {
  const { agent, answers } = askingAgent([
    request({ id: "1", mcp: { server: "paseo", tool: "read_usage" } }),
    request({ id: "2", name: "execute", title: "ls" }),
  ]);

  const { status } = await finishOwnAgent(agent, TOOLS, 60_000);

  assert.equal(status, "idle");
  assert.deepEqual(answers.map(({ id, response }) => [id, response.behavior]), [["1", "allow"], ["2", "deny"]]);
});

test("a refusal can say something else, for an agent that a person talks to", async () => {
  const { agent, answers } = askingAgent([request({ id: "1", kind: "question", name: "Which one?" })]);
  await finishOwnAgent(agent, TOOLS, 60_000, "Ask in the chat.");
  assert.deepEqual(answers[0]?.response, { behavior: "deny", message: "Ask in the chat." });
});

test("an agent that never stops asking runs out of time", async () => {
  const { agent } = askingAgent([request({ id: "1" })]);
  agent.respondToPermission = async () => {};

  assert.equal((await finishOwnAgent(agent, TOOLS, 20)).status, "timeout");
});

test("at a start, ends the plugin's hidden agents of an earlier process and no other", async () => {
  const JOB = { "staff-level-paseo.job": "first-lines" };
  const early = "2026-12-01T00:00:00Z";
  const agents = [
    { id: "hidden", background: true, metadata: JOB, createdAt: early },
    { id: "visible", metadata: JOB, createdAt: early },
    { id: "users", background: true, metadata: {}, createdAt: early },
    { id: "unmarked", background: true, createdAt: early },
    { id: "stuck", background: true, metadata: { "staff-level-paseo.job": "review" }, createdAt: early },
    { id: "new", background: true, metadata: JOB, createdAt: "2026-12-03T00:00:00Z" },
    { id: "at-work", background: true, metadata: { "staff-level-paseo.job": "setup" }, createdAt: early },
    { id: "second-page", background: true, metadata: JOB, createdAt: early },
  ];
  const archived: string[] = [];
  const paseo = {
    agents: {
      async list({ includeBackground, page }: { includeBackground: boolean; page: { cursor?: string } }) {
        assert.equal(includeBackground, true);
        const found = page.cursor ? agents.slice(7) : agents.slice(0, 7);
        return { entries: found.map((agent) => ({ agent })), pageInfo: { nextCursor: page.cursor ? null : "next" } };
      },
      ref: (id: string) => ({ archive: async () => { if (id === "stuck") throw new Error("busy"); archived.push(id); } }),
    },
  } as unknown as Parameters<typeof archiveLeftBehind>[0];

  await archiveLeftBehind(paseo, Date.parse("2026-12-02T00:00:00Z"), "at-work");

  assert.deepEqual(archived.sort(), ["hidden", "second-page"]);
});

test("a start goes on when the agents left behind cannot be listed", async () => {
  await archiveLeftBehind({ agents: { list: async () => { throw new Error("offline"); } } } as unknown as Parameters<typeof archiveLeftBehind>[0], 0, null);
});
