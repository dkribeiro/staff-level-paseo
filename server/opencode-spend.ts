import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { isDatabaseBusy, type SpendStore } from "./spend-store.ts";
import {
  count,
  isObject,
  MAIN_AGENT,
  milliseconds,
  NO_SKILL,
  parse,
  text,
  type CallOutcome,
  type JsonObject,
  type ToolCall,
  type TurnOutcome,
  type TurnRecord,
  type UsageEntry,
} from "./transcripts.ts";

export type ReaderStatus = "ok" | "missing" | "unsupported" | "busy";

interface ScanResult {
  status: ReaderStatus;
  sessions: number;
  changed: number;
  calls: number;
  /** Sessions that could not be stored, so their use is missing. */
  failed: number;
}

interface SessionRow {
  id: string;
  parent_id: string | null;
  directory: string | null;
  agent: string | null;
  fork_session_id: string | null;
}

interface UpdatedRow {
  id: string;
  updated: number;
}

interface ReplyRow {
  id: string;
  time_created: number;
  data: string;
}

interface MarkRow {
  id: string;
  type: "user" | "idle";
  time_created: number;
  data: string;
}

interface Source {
  db: DatabaseSync;
  sessions: Map<string, SessionRow>;
  updated: UpdatedRow[];
  replies: StatementSync;
  marks: StatementSync;
  /** Null before the version that keeps the parts of a message in their own table. */
  parts: StatementSync | null;
  lastReply: StatementSync;
}

interface SessionRows {
  replies: ReplyRow[];
  marks: MarkRow[];
  parts: Array<{ data: string }>;
}

const SQLITE_ERROR = 1;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_NOTADB = 26;

export function openCodeDbPath(env: NodeJS.ProcessEnv, home: string): string {
  const folder = join(env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode");
  return resolve(folder, env.OPENCODE_DB || "opencode.db");
}

function statusOf(error: unknown): ReaderStatus {
  const code = error instanceof Error && "errcode" in error && typeof error.errcode === "number" ? error.errcode & 0xff : null;
  if (code === SQLITE_BUSY || code === SQLITE_LOCKED) return "busy";
  if (code === SQLITE_ERROR || code === SQLITE_NOTADB) return "unsupported";
  throw error;
}

function openSource(path: string): Source {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("BEGIN");
    const hasForks = db.prepare("SELECT 1 FROM pragma_table_info('session_v2') WHERE name = 'fork_session_id'").get() !== undefined;
    const sessions = db.prepare(`SELECT id, parent_id, directory, agent, ${hasForks ? "fork_session_id" : "NULL AS fork_session_id"} FROM session_v2`)
      .all() as unknown[] as SessionRow[];
    const hasParts = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_part'").get() !== undefined;
    const updated = db.prepare(`
      SELECT id, MAX(updated) AS updated FROM (
        SELECT session_id AS id, MAX(time_updated) AS updated FROM session_message
        WHERE type IN ('assistant', 'idle') GROUP BY session_id
        ${hasParts ? "UNION ALL SELECT session_id, MAX(time_updated) FROM session_part WHERE type = 'tool' GROUP BY session_id" : ""}
      ) GROUP BY id
    `).all() as unknown[] as UpdatedRow[];
    db.exec("COMMIT");
    return {
      db,
      sessions: new Map(sessions.map((row) => [row.id, row])),
      updated,
      replies: db.prepare("SELECT id, time_created, data FROM session_message WHERE session_id = ? AND type = 'assistant'"),
      marks: db.prepare(`
        SELECT id, type, time_created, data FROM session_message
        WHERE session_id = ? AND type IN ('user', 'synthetic', 'idle') ORDER BY time_created, id
      `),
      parts: hasParts ? db.prepare("SELECT data FROM session_part WHERE session_id = ? AND type = 'tool'") : null,
      lastReply: db.prepare(`
        SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY time_created DESC LIMIT 1
      `),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

// A deleted parent or a parent cycle ends the walk at the last session reached.
function rootOf(sessions: Map<string, SessionRow>, sessionId: string): string {
  const seen = new Set([sessionId]);
  let current = sessionId;
  for (;;) {
    const parent = sessions.get(current)?.parent_id;
    if (!parent || seen.has(parent) || !sessions.has(parent)) return current;
    seen.add(parent);
    current = parent;
  }
}

/** The sessions that this one was forked from, the nearest first. A deleted one ends the list. */
function forkedFrom(sessions: Map<string, SessionRow>, sessionId: string): string[] {
  const found = new Set<string>();
  let origin = sessions.get(sessionId)?.fork_session_id;
  while (origin && !found.has(origin)) {
    found.add(origin);
    origin = sessions.get(origin)?.fork_session_id;
  }
  return [...found];
}

/** The same in a fork's copy, which has another id. */
function replyIdentity({ at, vendor, model, tokens }: UsageEntry): string {
  return ["reply", at, vendor, model, ...Object.values(tokens)].join(":");
}

function usageOf(reply: ReplyRow, agent: string): UsageEntry | null {
  const data = parse(reply.data);
  if (!data || !isObject(data.tokens)) return null;
  const tokens = data.tokens;
  const cache = isObject(tokens.cache) ? tokens.cache : null;
  const model = isObject(data.model) ? data.model : null;
  const time = isObject(data.time) ? data.time : null;
  const at = count(time?.created) || reply.time_created;
  return {
    day: new Date(at).toISOString().slice(0, 10),
    at,
    vendor: text(model?.providerID) ?? "",
    model: text(model?.id) ?? "unknown",
    skill: NO_SKILL,
    agent,
    tokens: {
      input: count(tokens.input),
      output: count(tokens.output) + count(tokens.reasoning),
      cacheRead: count(cache?.read),
      cacheWrite5m: count(cache?.write),
      cacheWrite1h: 0,
    },
    recordedCostUsd: typeof data.cost === "number" ? data.cost : null,
  };
}

function toolParts({ replies, parts }: SessionRows): JsonObject[] {
  const inMessages = replies.flatMap(({ data }) => {
    const content = parse(data)?.content;
    return Array.isArray(content) ? content : [];
  });
  return [...inMessages, ...parts.map(({ data }) => parse(data))].flatMap((part) => (isObject(part) && part.type === "tool" ? [part] : []));
}

function callOf(part: JsonObject, modelOf: (sessionId: string) => string | null): { call: ToolCall; outcome: CallOutcome } | null {
  const id = text(part.id);
  if (!id) return null;
  const tool = text(part.name) ?? "unknown";
  const state = isObject(part.state) ? part.state : null;
  const input = isObject(state?.input) ? state.input : null;
  const metadata = isObject(state?.metadata) ? state.metadata : null;
  const time = isObject(part.time) ? part.time : null;
  const at = milliseconds(time?.ran) ?? milliseconds(time?.created) ?? 0;
  const child = text(metadata?.sessionID);
  const call: ToolCall = {
    id,
    at,
    tool,
    command: tool === "shell" || tool === "bash" ? text(input?.command) : null,
    skill: tool === "skill" ? text(metadata?.name) ?? text(input?.name) ?? text(input?.id) : null,
    subagent: tool === "subagent" || tool === "task"
      ? { type: text(input?.agent) ?? text(input?.subagent_type), model: child ? modelOf(child) : null }
      : null,
  };
  const failedExit = typeof metadata?.exit === "number" && metadata.exit !== 0;
  // A subagent in the background goes on after its call has ended.
  const ended = (state?.status === "completed" || state?.status === "error") && metadata?.status !== "running";
  return {
    call,
    outcome: { id, endedAt: ended ? milliseconds(time?.completed) : null, durationMs: null, failed: ended ? state?.status === "error" || failedExit : null },
  };
}

const TURN_OUTCOMES = new Map<string | null, TurnOutcome>([["succeeded", "completed"], ["failed", "failed"], ["interrupted", "canceled"]]);

/** OpenCode marks the end of a turn; the turn began with the first prompt after the mark before it. */
function turnsOf(marks: readonly MarkRow[]): TurnRecord[] {
  const turns: TurnRecord[] = [];
  let startedAt: number | null = null;
  for (const { id, type, time_created: at, data } of marks) {
    if (type !== "idle") {
      startedAt ??= at;
      continue;
    }
    if (startedAt !== null) {
      turns.push({ id, startedAt, endedAt: at, durationMs: null, outcome: TURN_OUTCOMES.get(text(parse(data)?.outcome)) ?? null, model: null });
    }
    startedAt = null;
  }
  return turns;
}

export class OpenCodeSpend {
  private readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
  }

  scan(store: SpendStore): Promise<ScanResult> {
    return this.read(store, null);
  }

  async refresh(store: SpendStore, sessionId: string): Promise<void> {
    await this.read(store, sessionId);
  }

  /** Reads all sessions, or one with its subagents. A fork is read after its original, whose replies it has copies of. */
  private async read(store: SpendStore, onlyRoot: string | null): Promise<ScanResult> {
    const result: ScanResult = { status: "ok", sessions: 0, changed: 0, calls: 0, failed: 0 };
    const found = await stat(this.dbPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!found) return { ...result, status: "missing" };
    let source: Source;
    try {
      source = openSource(this.dbPath);
    } catch (error) {
      return { ...result, status: statusOf(error) };
    }
    const modelOf = (sessionId: string): string | null => {
      const model = parse((source.lastReply.get(sessionId) as { data: string } | undefined)?.data ?? "")?.model;
      return isObject(model) ? text(model.id) : null;
    };
    try {
      const origins = new Map(source.updated.map(({ id }) => [id, forkedFrom(source.sessions, id)]));
      const inRoot = source.updated.filter(({ id }) => onlyRoot === null || rootOf(source.sessions, id) === onlyRoot).map(({ id }) => id);
      const wanted = new Set(inRoot.flatMap((id) => [id, ...(origins.get(id) ?? [])]));
      const ordered = source.updated.filter(({ id }) => wanted.has(id))
        .sort((a, b) => (origins.get(a.id)?.length ?? 0) - (origins.get(b.id)?.length ?? 0));
      for (const { id, updated } of ordered) {
        const rootId = rootOf(source.sessions, id);
        result.sessions += 1;
        const path = `opencode:${id}`;
        if (store.file(path)?.mtimeMs === updated) continue;
        let rows: SessionRows;
        try {
          rows = {
            replies: source.replies.all(id) as unknown[] as ReplyRow[],
            marks: source.marks.all(id) as unknown[] as MarkRow[],
            parts: (source.parts?.all(id) ?? []) as unknown[] as SessionRows["parts"],
          };
        } catch (error) {
          result.status = statusOf(error);
          break;
        }
        const session = source.sessions.get(id);
        const agent = rootId === id ? MAIN_AGENT : session?.agent ?? MAIN_AGENT;
        const isFork = (origins.get(id)?.length ?? 0) > 0;
        const isCopy = (identity: string): boolean => !store.isOriginal("opencode", identity, path) && isFork;
        try {
          let calls = 0;
          await store.transaction(async () => {
            for (const reply of rows.replies) {
              const entry = usageOf(reply, agent);
              if (!entry || isCopy(replyIdentity(entry))) continue;
              store.recordUsage(path, entry, reply.id);
              calls += 1;
            }
            for (const part of toolParts(rows)) {
              const found = callOf(part, modelOf);
              if (!found || isCopy(`call:${found.call.id}:${found.call.at}`)) continue;
              store.recordCall(path, "opencode", found.call);
              store.recordOutcome(path, found.outcome);
            }
            for (const turn of turnsOf(rows.marks)) {
              if (!isCopy(`turn:${turn.startedAt}:${turn.endedAt}`)) store.recordTurn(path, turn);
            }
            store.saveFile({
              path,
              kind: "opencode",
              sessionId: rootId,
              agent,
              cwd: session?.directory ?? "",
              size: 0,
              mtimeMs: updated,
              offset: 0,
              parser: { model: "", lastTotal: 0 },
            });
          });
          result.changed += 1;
          result.calls += calls;
        } catch (error) {
          if (isDatabaseBusy(error)) throw error;
          result.failed += 1;
          console.error(`[staff-level-paseo] cannot store ${path}`, error);
        }
      }
    } finally {
      source.db.close();
    }
    return result;
  }
}
