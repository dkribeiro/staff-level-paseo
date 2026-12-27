// Transport only: the agent tools over HTTP, for agents whose session gets no native tools.
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { z } from "zod";
import { dataDir } from "./data-dir.ts";
import { sessionInstructions } from "./rules.ts";
import { asAgentId, LIGHT_GREP_GROUP, PACING_INSTRUCTIONS, PACING_OFF, toolsFor, type ServerParts, type UsageTool } from "./tools.ts";

const NOT_OFFERED = "This tool is not offered to this agent.";
const protocolVersions = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
const defaultProtocolVersion = "2025-03-26";
const maxRequestBytes = 64 * 1024;
const LISTEN_RETRY_MS = 5_000;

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

function loadToken(tokenPath: string): string {
  try {
    const existing = readFileSync(tokenPath, "utf8").trim();
    if (existing) return existing;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : null;
    if (code !== "ENOENT") throw error;
  }
  const token = randomBytes(32).toString("hex");
  mkdirSync(dirname(tokenPath), { recursive: true });
  writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
  chmodSync(tokenPath, 0o600);
  return token;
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
  port?: number;
  token?: string;
  tokenPath?: string;
  /** The text for agents in the light grep group. */
  lightGrep?: string;
}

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
  private readonly port: number;
  private readonly tokenPath: string;
  private token: string | null;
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
    // The old name still works. The port and the token stay the same: agents saved under it use them.
    const port = process.env.PASEO_STAFF_LEVEL_PASEO_MCP_PORT ?? process.env.PASEO_USAGE_LIMITS_MCP_PORT;
    this.port = options.port ?? Number(port ?? "16769");
    this.tokenPath = options.tokenPath ?? join(dataDir(), "mcp-token");
    this.token = options.token ?? null;
  }

  /** Read on first use, so that loading the plugin's modules touches no file. */
  private bearer(): string {
    this.token ??= loadToken(this.tokenPath);
    return `Bearer ${this.token}`;
  }

  config(agentId: string, session: ServedSession): { type: "http"; url: string; headers: Record<string, string> } {
    return {
      type: "http",
      url: `http://127.0.0.1:${this.port}/mcp?${queryOf(agentId, session)}`,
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

  /** Never rejects: a taken port, as for a moment during a reload, is tried again until it is free. */
  start(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.starting ??= this.listen().then(
      () => {
        this.listenError = null;
        this.endRetries();
      },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (message !== this.listenError) console.error(`[staff-level-paseo] the tools server cannot start: ${message}`);
        this.listenError = message;
        this.starting = null;
        if (!this.stopped) this.retryTimer ??= setInterval(() => void this.start(), LISTEN_RETRY_MS);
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

  private listen(): Promise<void> {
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
      server.listen(this.port, "127.0.0.1", () => {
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
    const { lite, groups, general, parts, saved } = sessionOf(url);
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
