// Transport only: the agent tools over HTTP, for agents whose session gets no native tools.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { dataDir } from "./data-dir.ts";
import { sessionInstructions } from "./rules.ts";
import { asAgentId, LIGHT_GREP_GROUP, PACING_INSTRUCTIONS, PACING_OFF, toolsFor, type ServerParts, type UsageTool } from "./tools.ts";

const NOT_OFFERED = "This tool is not offered to this agent.";
const protocolVersions = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
const defaultProtocolVersion = "2025-03-26";
const maxRequestBytes = 64 * 1024;
const LISTEN_RETRY_MS = 5_000;
const DEFAULT_PORT = 16769;
const MAX_PORT = 65_535;
/** The old name still works. */
const PORT_VARIABLES = ["PASEO_STAFF_LEVEL_PASEO_MCP_PORT", "PASEO_USAGE_LIMITS_MCP_PORT"];
/** How long an earlier process of this plugin may still hold its port, before another port is taken. */
const TAKEN_WAIT_MS = 5_000;
const TAKEN_POLL_MS = 100;

const portNoteSchema = z.object({ port: z.int().min(1).max(MAX_PORT), paseo: z.int() });

function isTaken(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EADDRINUSE";
}

/** The port the user set, or null. A value that is no port counts as not set, and the log says so. */
function portFromEnvironment(): number | null {
  for (const name of PORT_VARIABLES) {
    const value = process.env[name];
    const text = value?.trim();
    if (!text) continue;
    const port = Number(text);
    if (/^\d+$/.test(text) && port >= 1 && port <= MAX_PORT) return port;
    console.error(`[staff-level-paseo] ${name}=${JSON.stringify(value)} is not a whole number from 1 to ${MAX_PORT}, so it counts as not set`);
  }
  return null;
}

function argumentsOf(params: object | null): Record<string, unknown> {
  const value = params && "arguments" in params ? (params as { arguments?: unknown }).arguments : undefined;
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

type JsonRpcRequest = {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
};

/** The random text in this file, made on first use. */
function loadSecret(path: string): string {
  try {
    const existing = readFileSync(path, "utf8").trim();
    if (existing) return existing;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : null;
    if (code !== "ENOENT") throw error;
  }
  const secret = randomBytes(32).toString("hex");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${secret}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return secret;
}

function sendJson(response: ServerResponse, status: number, value: object): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

async function readBody(request: IncomingMessage): Promise<JsonRpcRequest> {
  let body = "";
  request.setEncoding("utf8");
  for await (const chunk of request) {
    body += String(chunk);
    if (Buffer.byteLength(body) > maxRequestBytes) throw new Error("request too large");
  }
  const value: unknown = JSON.parse(body);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid request");
  return value as JsonRpcRequest;
}

function rpcResult(id: unknown, result: object): object {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function rpcError(id: unknown, code: number, message: string): object {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

async function callTool(tool: UsageTool, listed: readonly UsageTool[], args: unknown, agentId: string | null): Promise<object> {
  // An agent keeps the list it got, so it can call a pacing tool after pacing is switched off.
  if (!listed.includes(tool)) return { content: [{ type: "text", text: tool.pacing ? PACING_OFF : NOT_OFFERED }] };
  const input = tool.input.safeParse(args);
  if (!input.success) return { content: [{ type: "text", text: z.prettifyError(input.error) }], isError: true };
  const { text, structuredContent } = await tool.run(input.data, agentId);
  return { content: [{ type: "text", text }], ...(structuredContent === undefined ? {} : { structuredContent }) };
}

/** What one agent's session gets from the server, kept in its URL. */
export interface ServedSession {
  lite: boolean;
  groups: readonly string[];
  /** Whether it gets the tools that belong to no group, and the text about them. */
  general: boolean;
  parts: ServerParts;
}

interface ServerOptions {
  /** A port the user chose. The server takes this one or none. */
  port?: number;
  /** The port without a choice. When it is taken, the server moves to a free one. */
  defaultPort?: number;
  takenWaitMs?: number;
  /** The process of the Paseo that runs the plugin. It stays the same while the plugin reloads. */
  paseo?: number;
  token?: string;
  tokenPath?: string;
  /** What signs the addresses of the plugin's own agents. */
  jobSecret?: string;
  /** The text for agents in the light grep group. */
  lightGrep?: string;
}

/** The groups that an address may name without a key. Every other group is a job of the plugin's own agents. */
const OPEN_GROUPS: ReadonlySet<string> = new Set([LIGHT_GREP_GROUP]);

/**
 * The address an older agent saved has none of the marks. It gets the general tools and their text,
 * without the rules: those come from the open hook, as for every agent.
 */
function sessionOf(url: URL): ServedSession & { saved: boolean } {
  const { searchParams } = url;
  return {
    lite: searchParams.get("lite") === "1",
    groups: searchParams.getAll("group"),
    general: searchParams.get("general") !== "0",
    parts: { tools: searchParams.get("tools") !== "0", instructions: searchParams.get("text") !== "0" },
    saved: !searchParams.has("text"),
  };
}

function queryOf(agentId: string, { lite, groups, general, parts }: ServedSession): URLSearchParams {
  const query = new URLSearchParams({ agent: agentId });
  if (lite) query.set("lite", "1");
  for (const group of groups) query.append("group", group);
  if (!general) query.set("general", "0");
  if (!parts.tools) query.set("tools", "0");
  query.set("text", parts.instructions ? "1" : "0");
  return query;
}

export class UsageMcpServer {
  private readonly tools: readonly UsageTool[];
  private readonly pacingEnabled: () => boolean;
  private readonly lightGrep: string | null;
  private readonly chosenPort: number | null;
  private readonly defaultPort: number;
  private readonly takenWaitMs: number;
  private readonly paseo: number;
  private readonly tokenPath: string;
  private token: string | null;
  private jobSecret: string | null;
  private server: Server | null = null;
  private starting: Promise<void> | null = null;
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private listenError: string | null = null;
  private stopped = false;

  constructor(
    tools: readonly UsageTool[],
    pacingEnabled: () => boolean,
    options: ServerOptions = {},
  ) {
    this.tools = tools;
    this.pacingEnabled = pacingEnabled;
    this.lightGrep = options.lightGrep ?? null;
    this.chosenPort = options.port ?? portFromEnvironment();
    // The default port and the token stay the same: agents saved by older versions use them.
    this.defaultPort = options.defaultPort ?? DEFAULT_PORT;
    this.takenWaitMs = options.takenWaitMs ?? TAKEN_WAIT_MS;
    this.paseo = options.paseo ?? process.ppid;
    this.tokenPath = options.tokenPath ?? join(dataDir(), "mcp-token");
    this.token = options.token ?? null;
    this.jobSecret = options.jobSecret ?? null;
  }

  /** Read on first use, so that loading the plugin's modules touches no file. */
  private bearer(): string {
    this.token ??= loadSecret(this.tokenPath);
    return `Bearer ${this.token}`;
  }

  /**
   * Shows that the plugin itself put this agent in the group. All agents share the token, so a group or an
   * agent id in an address says nothing by itself. The same after a reload: a turn that goes on keeps its tools.
   */
  private jobKey(agentId: string, group: string): string {
    this.jobSecret ??= loadSecret(join(dirname(this.tokenPath), "mcp-job-secret"));
    return createHmac("sha256", this.jobSecret).update(JSON.stringify([agentId, group])).digest("hex");
  }

  private hasKey(keys: readonly string[], agentId: string, group: string): boolean {
    const expected = Buffer.from(this.jobKey(agentId, group));
    return keys.some((key) => key.length === expected.length && timingSafeEqual(Buffer.from(key), expected));
  }

  /** The groups that an address may use, of those it names. */
  private admitted(groups: readonly string[], { searchParams }: URL): string[] {
    const agentId = asAgentId(searchParams.get("agent") ?? "");
    const keys = searchParams.getAll("key").filter((key) => /^[0-9a-f]+$/.test(key));
    return groups.filter((group) => OPEN_GROUPS.has(group) || (agentId !== null && keys.length > 0 && this.hasKey(keys, agentId, group)));
  }

  config(agentId: string, session: ServedSession): { type: "http"; url: string; headers: Record<string, string> } {
    const query = queryOf(agentId, session);
    for (const group of session.groups) if (!OPEN_GROUPS.has(group)) query.append("key", this.jobKey(agentId, group));
    return {
      type: "http",
      url: `http://127.0.0.1:${this.address()?.port ?? this.chosenPort ?? this.defaultPort}/mcp?${query}`,
      headers: { Authorization: this.bearer() },
    };
  }

  address(): AddressInfo | null {
    const address = this.server?.address();
    return address && typeof address === "object" ? address : null;
  }

  /** Why agents that need this server get no tools now. */
  failure(): string | null {
    return this.listenError === null ? null : `The tools server for older agents is down: ${this.listenError}`;
  }

  /**
   * Never rejects. Once it resolves, the server's address is settled, or it cannot start and says why.
   * A chosen port that is taken is tried again until it is free.
   */
  start(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.starting ??= this.open().then(
      () => {
        this.listenError = null;
        this.endRetries();
      },
      (error: unknown) => {
        if (this.stopped) return;
        const message = error instanceof Error ? error.message : String(error);
        if (message !== this.listenError) console.error(`[staff-level-paseo] the tools server cannot start: ${message}`);
        this.listenError = message;
        this.starting = null;
        this.retryTimer ??= setInterval(() => void this.start(), LISTEN_RETRY_MS);
      },
    );
    return this.starting;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.endRetries();
    // A server that is still about to listen cannot be closed yet.
    await this.starting;
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }

  private endRetries(): void {
    if (this.retryTimer) clearInterval(this.retryTimer);
    this.retryTimer = null;
  }

  private async open(): Promise<void> {
    if (this.chosenPort !== null) return this.listen(this.chosenPort);
    const wanted = this.portBeforeReload() ?? this.defaultPort;
    try {
      await this.listenOnceFree(wanted);
    } catch (error) {
      if (!isTaken(error) || this.stopped) throw error;
      // Something else keeps it, as a second Paseo on this computer does.
      await this.listenElsewhere(wanted);
      console.log(`[staff-level-paseo] port ${wanted} is taken, so the tools server listens on ${this.address()?.port}`);
    }
    this.notePort();
  }

  /** The default port if that is another one, since agents saved by older versions have it; else a free one. */
  private async listenElsewhere(taken: number): Promise<void> {
    if (taken !== this.defaultPort) {
      try {
        return await this.listen(this.defaultPort);
      } catch (error) {
        if (!isTaken(error)) throw error;
      }
    }
    await this.listen(0);
  }

  private async listenOnceFree(port: number): Promise<void> {
    const deadline = Date.now() + this.takenWaitMs;
    for (;;) {
      try {
        return await this.listen(port);
      } catch (error) {
        if (!isTaken(error) || Date.now() >= deadline) throw error;
        await delay(TAKEN_POLL_MS);
        if (this.stopped) throw error;
      }
    }
  }

  private portNotePath(): string {
    return join(dirname(this.tokenPath), "mcp-port");
  }

  /**
   * The port before a reload of the plugin. Sessions that stayed open have it in their address. After a
   * restart of Paseo every session opens again, so then the default port is the better one.
   */
  private portBeforeReload(): number | null {
    try {
      const note = portNoteSchema.parse(JSON.parse(readFileSync(this.portNotePath(), "utf8")));
      return note.paseo === this.paseo ? note.port : null;
    } catch {
      // Without a note that can be read, the default port is the right one.
      return null;
    }
  }

  private notePort(): void {
    try {
      mkdirSync(dirname(this.portNotePath()), { recursive: true });
      writeFileSync(this.portNotePath(), JSON.stringify({ port: this.address()?.port, paseo: this.paseo }));
    } catch (error) {
      console.error(`[staff-level-paseo] cannot note the tools server's port: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private listen(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((request, response) => {
        void this.handle(request, response).catch((error: unknown) => {
          if (!response.headersSent) {
            sendJson(response, 500, rpcError(null, -32603, error instanceof Error ? error.message : String(error)));
          } else {
            response.end();
          }
        });
      });
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        this.server = server;
        resolve();
      });
    });
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let expected: string;
    try {
      expected = this.bearer();
    } catch (error) {
      // The message names the file, and whoever asks has not shown a token.
      console.error(`[staff-level-paseo] cannot read the tools server's token: ${error instanceof Error ? error.message : String(error)}`);
      sendJson(response, 500, { error: "the server's token cannot be read" });
      return;
    }
    if (request.headers.authorization !== expected) {
      sendJson(response, 401, { error: "unauthorized" });
      return;
    }
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname !== "/mcp" || request.method !== "POST") {
      sendJson(response, 404, { error: "not found" });
      return;
    }
    let message: JsonRpcRequest;
    try {
      message = await readBody(request);
    } catch (error) {
      sendJson(response, 400, rpcError(null, -32700, error instanceof Error ? error.message : String(error)));
      return;
    }
    const { lite, groups: named, general, parts, saved } = sessionOf(url);
    const groups = this.admitted(named, url);
    const pacing = general && !lite && this.pacingEnabled();
    const listed = parts.tools ? toolsFor(this.tools, { lite, pacing, groups, general }) : [];
    const agentId = asAgentId(url.searchParams.get("agent") ?? "");
    if (message.method === "notifications/initialized") {
      response.writeHead(202);
      response.end();
      return;
    }
    if (message.method === "initialize") {
      const requested = message.params && typeof message.params === "object" && "protocolVersion" in message.params
        ? String(message.params.protocolVersion)
        : defaultProtocolVersion;
      const lightGrep = groups.includes(LIGHT_GREP_GROUP) ? this.lightGrep : null;
      const texts = saved ? (pacing ? [PACING_INSTRUCTIONS] : []) : sessionInstructions({ lite, pacing, lightGrep });
      const instructions = parts.instructions ? texts : [];
      sendJson(response, 200, rpcResult(message.id, {
        protocolVersion: protocolVersions.has(requested) ? requested : defaultProtocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "staff-level-paseo", version: "1.0.0" },
        ...(instructions.length > 0 ? { instructions: instructions.join("\n\n") } : {}),
      }));
      return;
    }
    if (message.method === "ping") {
      sendJson(response, 200, rpcResult(message.id, {}));
      return;
    }
    if (message.method === "tools/list") {
      sendJson(response, 200, rpcResult(message.id, {
        tools: listed.map(({ name, description, input }) => ({
          name,
          description,
          inputSchema: z.toJSONSchema(input, { io: "input" }),
        })),
      }));
      return;
    }
    if (message.method === "tools/call") {
      const params = message.params && typeof message.params === "object" ? message.params : null;
      const name = params && "name" in params ? String(params.name) : "";
      const tool = this.tools.find((candidate) => candidate.name === name);
      if (!tool) {
        sendJson(response, 200, rpcError(message.id, -32602, `Unknown tool: ${name}`));
        return;
      }
      sendJson(response, 200, rpcResult(message.id, await callTool(tool, listed, argumentsOf(params), agentId)));
      return;
    }
    sendJson(response, 200, rpcError(message.id, -32601, `Method not found: ${String(message.method)}`));
  }
}
