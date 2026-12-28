import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { PricedTokens } from "./pricing";
import { ranBy, type RanBy, UNCLASSIFIED } from "./spend-calls.ts";
import { maskSecrets } from "./spend-mask.ts";
import { isProgramName } from "./spend-programs.ts";
import { MAIN_AGENT, NO_SKILL } from "./transcripts.ts";
import type { CallOutcome, LastTurn, ParserState, ToolCall, TranscriptKind, TurnOutcome, TurnRecord, UsageEntry } from "./transcripts";

const SCHEMA_VERSION = 11;
/** A database this old or newer is only ever added to: it can hold what no transcript has any more. */
const OLDEST_KEPT_VERSION = 10;
const BUSY_TIMEOUT_MS = 5_000;
const SQLITE_BUSY = 5;

export interface FileState {
  path: string;
  kind: TranscriptKind;
  sessionId: string;
  agent: string;
  cwd: string;
  size: number;
  mtimeMs: number;
  offset: number;
  parser: ParserState;
}

export interface KnownFile extends FileState {
  /** How far it was ever read, also when an upgrade marked it to be read again. */
  readBefore: number;
}

interface RecordedEvent {
  at: number;
  kind: string;
  agentId: string | null;
  provider: string | null;
  detail: string;
}

export interface SessionUsage {
  sessionId: string;
  kind: TranscriptKind;
  cwd: string;
  vendor: string;
  model: string;
  skill: string;
  agent: string;
  tokens: PricedTokens;
  recordedCostUsd: number | null;
  calls: number;
}

export interface PacingDayCounts {
  day: string;
  events: Record<string, number>;
  autoCompactions: number;
  manualCompactions: number;
  heartbeats: number;
  calls: number;
  tokens: number;
}

export interface ContextTrend {
  lastCompactionAt: number | null;
  callsSinceCompaction: number;
  growthPerCall: number | null;
}

/** One use of something by a session. "line" is a whole command line, with its secrets masked. */
export interface Use {
  kind: "tool" | "command" | "line" | "skill" | "subagent";
  name: string;
  at: number;
  sessionId: string;
  transcript: TranscriptKind;
  durationMs: number | null;
  failed: boolean | null;
  /** The subagent's model. */
  model: string | null;
}

/** Skills and subagents that model calls were made for: older rows have only these. */
export interface AttributedUse {
  kind: "skill" | "subagent";
  name: string;
  sessionId: string;
  calls: number;
  firstAt: number;
  lastAt: number;
}

export interface Mention {
  firstAt: number;
  lastAt: number;
}

export interface SessionTurn {
  sessionId: string;
  transcript: TranscriptKind;
  at: number;
  durationMs: number | null;
  outcome: TurnOutcome | null;
  model: string | null;
}

interface FileRow {
  path: string;
  kind: TranscriptKind;
  session_id: string;
  agent: string;
  cwd: string;
  size: number;
  mtime_ms: number;
  offset: number;
  model: string;
  last_total: number;
  turn: string | null;
}

interface MessageRow {
  session_id: string;
  kind: TranscriptKind;
  cwd: string;
  vendor: string;
  model: string;
  skill: string;
  agent: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write_5m: number;
  cache_write_1h: number;
  recorded_cost: number | null;
  calls: number;
}

interface UseRow {
  kind: Use["kind"];
  name: string;
  at: number;
  session_id: string;
  transcript: TranscriptKind;
  duration_ms: number | null;
  failed: number | null;
  model: string | null;
}

/** A subagent call whose transcript names no type. */
const NO_TYPE = "(no type recorded)";
const TABLES = ["files", "messages", "tools", "bash_commands", "compactions", "calls", "turns", "originals"];

const VERSION_10 = `
  DROP TABLE IF EXISTS usage; ${TABLES.map((table) => `DROP TABLE IF EXISTS ${table};`).join(" ")}
  CREATE TABLE files (
    path TEXT PRIMARY KEY, kind TEXT NOT NULL, session_id TEXT NOT NULL, agent TEXT NOT NULL,
    cwd TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms REAL NOT NULL, offset INTEGER NOT NULL,
    model TEXT NOT NULL, last_total INTEGER NOT NULL
  );
  CREATE TABLE messages (
    path TEXT NOT NULL, message_id TEXT NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL, vendor TEXT NOT NULL,
    model TEXT NOT NULL,
    skill TEXT NOT NULL, agent TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
    cache_read INTEGER NOT NULL, cache_write_5m INTEGER NOT NULL, cache_write_1h INTEGER NOT NULL,
    recorded_cost REAL,
    PRIMARY KEY (path, message_id)
  ) WITHOUT ROWID;
  CREATE TABLE tools (
    path TEXT NOT NULL, at INTEGER NOT NULL, tool TEXT NOT NULL, tool_id TEXT NOT NULL,
    PRIMARY KEY (path, tool_id)
  ) WITHOUT ROWID;
  CREATE TABLE bash_commands (
    path TEXT NOT NULL, at INTEGER NOT NULL, command TEXT NOT NULL, command_id TEXT NOT NULL,
    PRIMARY KEY (path, command_id)
  ) WITHOUT ROWID;
  CREATE TABLE compactions (
    path TEXT NOT NULL, at INTEGER NOT NULL, trigger TEXT NOT NULL, pre_tokens INTEGER NOT NULL,
    PRIMARY KEY (path, at)
  ) WITHOUT ROWID;
  CREATE INDEX messages_day ON messages (day);
  CREATE INDEX messages_at ON messages (at);
  CREATE INDEX messages_id_at ON messages (message_id, at);
  CREATE INDEX files_session ON files (session_id);
  CREATE INDEX tools_at ON tools (at);
  CREATE INDEX bash_commands_at ON bash_commands (at);
`;

/**
 * What each version adds to the one before it. An entry may add tables and columns and mark files to
 * be read again, but must not drop rows: harnesses delete old transcripts, so nothing could refill them.
 */
const UPGRADES = new Map<number, string>([
  // The call id is set on a tool or command whose call was its alone. `calls` has that call's duration and outcome.
  [11, `
    ALTER TABLE tools ADD COLUMN call_id TEXT;
    ALTER TABLE bash_commands ADD COLUMN call_id TEXT;
    ALTER TABLE files ADD COLUMN turn TEXT;
    CREATE TABLE calls (
      path TEXT NOT NULL, call_id TEXT NOT NULL, at INTEGER NOT NULL, tool TEXT, command TEXT, skill TEXT,
      is_subagent INTEGER NOT NULL, subagent_type TEXT, subagent_model TEXT, duration_ms INTEGER, failed INTEGER,
      PRIMARY KEY (path, call_id)
    ) WITHOUT ROWID;
    CREATE TABLE turns (
      path TEXT NOT NULL, turn_id TEXT NOT NULL, at INTEGER NOT NULL, duration_ms INTEGER, outcome TEXT, model TEXT,
      PRIMARY KEY (path, turn_id)
    ) WITHOUT ROWID;
    -- A negative size marks a file to be read again, and keeps how far it was read: a shorter file is another one.
    UPDATE files SET size = -1 - offset, mtime_ms = -1, offset = 0, last_total = 0,
      model = CASE WHEN kind IN ('pi', 'omp') THEN '' ELSE kind END;
  `],
]);

const ALL_USES = `
  SELECT 'tool' AS kind, t.tool AS name, t.at, f.session_id, f.kind AS transcript, c.duration_ms, c.failed, NULL AS model
    FROM tools t JOIN files f ON f.path = t.path LEFT JOIN calls c ON c.path = t.path AND c.call_id = t.call_id
    WHERE t.at >= $since
  UNION ALL
  SELECT 'command', b.command, b.at, f.session_id, f.kind, c.duration_ms, c.failed, NULL
    FROM bash_commands b JOIN files f ON f.path = b.path LEFT JOIN calls c ON c.path = b.path AND c.call_id = b.call_id
    WHERE b.at >= $since
  UNION ALL
  SELECT 'line', c.command, c.at, f.session_id, f.kind, c.duration_ms, c.failed, NULL
    FROM calls c JOIN files f ON f.path = c.path WHERE c.command IS NOT NULL AND c.at >= $since
  UNION ALL
  SELECT 'skill', c.skill, c.at, f.session_id, f.kind, c.duration_ms, c.failed, NULL
    FROM calls c JOIN files f ON f.path = c.path WHERE c.skill IS NOT NULL AND c.at >= $since
  UNION ALL
  SELECT 'subagent', COALESCE(c.subagent_type, '${NO_TYPE}'), c.at, f.session_id, f.kind, c.duration_ms, c.failed, c.subagent_model
    FROM calls c JOIN files f ON f.path = c.path WHERE c.is_subagent = 1 AND c.at >= $since
`;

/** Whether another connection held the database for longer than the busy timeout. */
export function isDatabaseBusy(error: unknown): boolean {
  return error instanceof Error && "errcode" in error && typeof error.errcode === "number" && (error.errcode & 0xff) === SQLITE_BUSY;
}

/** A command that cannot be understood must not stop the rest of its transcript, and unmasked it is not stored. */
function understood(call: ToolCall): RanBy & { command: string | null } {
  try {
    return { ...ranBy(call), command: call.command === null ? null : maskSecrets(call.command) };
  } catch (error) {
    console.error("[staff-level-paseo] cannot understand a command, so its call is counted without it", error);
    return { tools: call.tool === null ? [] : [call.tool], commands: [UNCLASSIFIED], toolAlone: true, commandAlone: true, command: null };
  }
}

export class SpendStore {
  private readonly db: DatabaseSync;
  private readonly selectFile: StatementSync;
  private readonly upsertFile: StatementSync;
  private readonly upsertMessage: StatementSync;
  private readonly addCall: StatementSync;
  private readonly endCall: StatementSync;
  private readonly addTurn: StatementSync;
  private readonly addTool: StatementSync;
  private readonly addShellCommand: StatementSync;
  private readonly addOriginal: StatementSync;
  private readonly selectOriginal: StatementSync;
  private readonly forgetTools: StatementSync;
  private readonly forgetShellCommands: StatementSync;
  /** Events that wait for the open transaction to end, which could take them back. */
  private readonly waitingEvents: RecordedEvent[] = [];
  private inTransaction = false;

  constructor(path: string, busyTimeoutMs = BUSY_TIMEOUT_MS) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      this.prepareSchema();
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.selectFile = this.db.prepare("SELECT * FROM files WHERE path = ?");
    this.upsertFile = this.db.prepare(`
      INSERT INTO files (path, kind, session_id, agent, cwd, size, mtime_ms, offset, model, last_total, turn)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (path) DO UPDATE SET cwd = excluded.cwd, size = excluded.size, mtime_ms = excluded.mtime_ms,
        offset = excluded.offset, model = excluded.model, last_total = excluded.last_total,
        turn = excluded.turn
    `);
    this.upsertMessage = this.db.prepare(`
      INSERT INTO messages (path, message_id, day, at, vendor, model, skill, agent, input, output, cache_read,
        cache_write_5m, cache_write_1h, recorded_cost)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (path, message_id) DO UPDATE SET input = excluded.input, output = excluded.output,
        cache_read = excluded.cache_read, cache_write_5m = excluded.cache_write_5m,
        cache_write_1h = excluded.cache_write_1h, recorded_cost = excluded.recorded_cost
      WHERE excluded.input + excluded.output + excluded.cache_read + excluded.cache_write_5m + excluded.cache_write_1h
        > messages.input + messages.output + messages.cache_read + messages.cache_write_5m + messages.cache_write_1h
    `);
    // The upserts fill the columns that rows from an older version do not have.
    this.addTool = this.db.prepare(`
      INSERT INTO tools (path, at, tool, tool_id, call_id) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (path, tool_id) DO UPDATE SET at = excluded.at, tool = excluded.tool, call_id = excluded.call_id
    `);
    this.addShellCommand = this.db.prepare(`
      INSERT INTO bash_commands (path, at, command, command_id, call_id) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (path, command_id) DO UPDATE SET at = excluded.at, command = excluded.command, call_id = excluded.call_id
    `);
    this.addOriginal = this.db.prepare("INSERT INTO originals (kind, id, path) VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
    this.selectOriginal = this.db.prepare("SELECT path FROM originals WHERE kind = ? AND id = ?");
    // The ids of a call's names are its own id, or that with ":" and a number, and ";" comes after ":".
    this.forgetTools = this.db.prepare("DELETE FROM tools WHERE path = ? AND (tool_id = ? OR (tool_id >= ? AND tool_id < ?))");
    this.forgetShellCommands = this.db.prepare("DELETE FROM bash_commands WHERE path = ? AND (command_id = ? OR (command_id >= ? AND command_id < ?))");
    this.addCall = this.db.prepare(`
      INSERT INTO calls (path, call_id, at, tool, command, skill, is_subagent, subagent_type, subagent_model)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (path, call_id) DO UPDATE SET at = excluded.at, tool = excluded.tool, command = excluded.command,
        skill = excluded.skill, is_subagent = excluded.is_subagent,
        subagent_type = COALESCE(subagent_type, excluded.subagent_type),
        subagent_model = COALESCE(subagent_model, excluded.subagent_model)
    `);
    // The first record of an end is the end; a transcript can repeat it later.
    this.endCall = this.db.prepare(`
      UPDATE calls SET
        duration_ms = COALESCE(duration_ms, $durationMs, CASE WHEN at > 0 AND $endedAt >= at THEN $endedAt - at END),
        failed = COALESCE(failed, $failed),
        subagent_type = COALESCE(subagent_type, $type), subagent_model = COALESCE($model, subagent_model)
      WHERE path = $path AND call_id = $id
    `);
    // A turn can go on after a reply that seemed to end it, so the last end counts.
    this.addTurn = this.db.prepare(`
      INSERT INTO turns (path, turn_id, at, duration_ms, outcome, model)
      VALUES ($path, $id, $at, COALESCE($durationMs, CASE WHEN $endedAt >= $startedAt THEN $endedAt - $startedAt END), $outcome, $model)
      ON CONFLICT (path, turn_id) DO UPDATE SET
        duration_ms = COALESCE(excluded.duration_ms, duration_ms),
        outcome = CASE WHEN $endedAt IS NULL THEN COALESCE(excluded.outcome, outcome) ELSE excluded.outcome END,
        model = COALESCE(excluded.model, model)
    `);
  }

  private prepareSchema(): void {
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    // A later version only added to this one, so this code can still use it.
    if (this.version() < SCHEMA_VERSION) this.upgrade();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        at INTEGER NOT NULL, kind TEXT NOT NULL, agent_id TEXT, provider TEXT, detail TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_at ON events (at);
      -- Which transcript counts what a fork can have a copy of.
      CREATE TABLE IF NOT EXISTS originals (kind TEXT NOT NULL, id TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (kind, id)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS originals_path ON originals (path);
    `);
  }

  private version(): number {
    return (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  }

  private upgrade(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Another process can have upgraded it while this one waited for the lock.
      const found = this.version();
      if (found < OLDEST_KEPT_VERSION) this.db.exec(VERSION_10);
      for (const [version, sql] of UPGRADES) {
        if (version > found) this.db.exec(sql);
      }
      if (found === OLDEST_KEPT_VERSION) this.forgetWrongPrograms();
      this.db.exec(`PRAGMA user_version = ${Math.max(found, SCHEMA_VERSION)}; COMMIT;`);
    } catch (error) {
      this.takeBack("ROLLBACK");
      throw error;
    }
  }

  /**
   * Version 10 could take a piece of an argument for a program. Transcripts that are still there are read
   * again and give the right names; for the others this keeps the count, without the name.
   */
  private forgetWrongPrograms(): void {
    const update = this.db.prepare("UPDATE bash_commands SET command = ? WHERE command = ?");
    for (const { command } of this.db.prepare("SELECT DISTINCT command FROM bash_commands").all() as Array<{ command: string }>) {
      if (!isProgramName(command)) update.run(UNCLASSIFIED, command);
    }
  }

  file(path: string): KnownFile | null {
    const row = this.selectFile.get(path) as FileRow | undefined;
    if (!row) return null;
    return {
      path: row.path,
      kind: row.kind,
      sessionId: row.session_id,
      agent: row.agent,
      cwd: row.cwd,
      size: row.size,
      mtimeMs: row.mtime_ms,
      offset: row.offset,
      readBefore: row.size < 0 ? -1 - row.size : row.offset,
      parser: { model: row.model, lastTotal: row.last_total, turn: row.turn === null ? null : JSON.parse(row.turn) as LastTurn },
    };
  }

  forget(path: string): void {
    this.allOrNothing(() => {
      for (const table of TABLES) this.db.prepare(`DELETE FROM ${table} WHERE path = ?`).run(path);
    });
  }

  move(path: string, newPath: string): void {
    this.allOrNothing(() => {
      for (const table of TABLES) this.db.prepare(`UPDATE ${table} SET path = ? WHERE path = ?`).run(newPath, path);
    });
  }

  /** A savepoint, unlike BEGIN, also works inside an open transaction. */
  private allOrNothing(work: () => void): void {
    this.db.exec("SAVEPOINT all_or_nothing");
    try {
      work();
      this.db.exec("RELEASE all_or_nothing");
    } catch (error) {
      this.takeBack("ROLLBACK TO all_or_nothing; RELEASE all_or_nothing");
      throw error;
    }
  }

  /**
   * Takes back what was begun, after an error. On some errors, such as a full disk, SQLite has done that
   * itself, and then there is nothing left to take back: the first error is the one to pass on.
   */
  private takeBack(sql: string): void {
    try {
      this.db.exec(sql);
    } catch {
      // Should a transaction still be open, the next BEGIN fails and says so.
    }
  }

  paths(): string[] {
    return (this.db.prepare("SELECT path FROM files").all() as Array<{ path: string }>).map((row) => row.path);
  }

  transcriptFiles(): Array<{ path: string; kind: TranscriptKind; sessionId: string }> {
    return this.db.prepare("SELECT path, kind, session_id AS sessionId FROM files WHERE kind NOT IN ('opencode', 'sidecar')")
      .all().map((row) => ({ ...row })) as Array<{ path: string; kind: TranscriptKind; sessionId: string }>;
  }

  hasClaudeTranscript(sessionId: string): boolean {
    return this.db.prepare("SELECT 1 FROM files WHERE session_id = ? AND kind = 'claude' AND agent = ? LIMIT 1")
      .get(sessionId, MAIN_AGENT) !== undefined;
  }

  hasTranscript(sessionId: string): boolean {
    return this.db.prepare("SELECT 1 FROM files WHERE session_id = ? AND kind <> 'sidecar' LIMIT 1").get(sessionId) !== undefined;
  }

  /** Paseo's own record of a session is a second count once a transcript of that session is read. */
  forgetRepeatedSidecars(): void {
    const rows = this.db.prepare(`
      SELECT path FROM files f WHERE kind = 'sidecar'
        AND EXISTS (SELECT 1 FROM files t WHERE t.session_id = f.session_id AND t.kind <> 'sidecar')
    `).all() as Array<{ path: string }>;
    for (const { path } of rows) this.forget(path);
  }

  hasEntryElsewhere(kind: TranscriptKind, messageId: string, at: number, path: string): boolean {
    return this.db.prepare(`
      SELECT 1 FROM messages m JOIN files f ON f.path = m.path
      WHERE m.message_id = ? AND m.at = ? AND m.path <> ? AND f.kind = ?
      LIMIT 1
    `).get(messageId, at, path, kind) !== undefined;
  }

  hasCallElsewhere(kind: TranscriptKind, callId: string, at: number, path: string): boolean {
    return this.db.prepare(`
      SELECT 1 FROM calls c JOIN files f ON f.path = c.path
      WHERE c.call_id = ? AND c.at = ? AND c.path <> ? AND f.kind = ?
      LIMIT 1
    `).get(callId, at, path, kind) !== undefined;
  }

  /** Remembers the first transcript that has this, and says whether it is this one. */
  isOriginal(kind: TranscriptKind, id: string, path: string): boolean {
    this.addOriginal.run(kind, id, path);
    return (this.selectOriginal.get(kind, id) as { path: string }).path === path;
  }

  async transaction(work: () => Promise<void>): Promise<void> {
    this.db.exec("BEGIN");
    this.inTransaction = true;
    try {
      await work();
      this.db.exec("COMMIT");
    } catch (error) {
      this.takeBack("ROLLBACK");
      throw error;
    } finally {
      this.inTransaction = false;
      this.writeEventsAfterTransaction();
    }
  }

  /** A file that was recorded as Pi's and is Oh My Pi's. */
  turnOutToBeOmp(path: string): void {
    this.db.prepare("UPDATE files SET kind = 'omp' WHERE path = ?").run(path);
    this.db.prepare("UPDATE OR IGNORE originals SET kind = 'omp' WHERE path = ?").run(path);
  }

  saveFile(state: FileState): void {
    this.upsertFile.run(
      state.path,
      state.kind,
      state.sessionId,
      state.agent,
      state.cwd,
      state.size,
      state.mtimeMs,
      state.offset,
      state.parser.model,
      state.parser.lastTotal,
      state.parser.turn ? JSON.stringify(state.parser.turn) : null,
    );
  }

  recordUsage(path: string, entry: UsageEntry, messageId: string): void {
    const { tokens } = entry;
    this.upsertMessage.run(
      path,
      messageId,
      entry.day,
      entry.at,
      entry.vendor,
      entry.model,
      entry.skill,
      entry.agent,
      tokens.input,
      tokens.output,
      tokens.cacheRead,
      tokens.cacheWrite5m,
      tokens.cacheWrite1h,
      entry.recordedCostUsd,
    );
  }

  recordCompaction(path: string, at: number, trigger: string, preTokens: number): void {
    this.db.prepare("INSERT OR IGNORE INTO compactions (path, at, trigger, pre_tokens) VALUES (?, ?, ?, ?)")
      .run(path, at, trigger, preTokens);
  }

  recordEvent(kind: string, agentId: string | null, provider: string | null, detail: string): void {
    this.waitingEvents.push({ at: Date.now(), kind, agentId, provider, detail });
    if (!this.inTransaction) this.writeEvents();
  }

  private writeEvents(): void {
    const insert = this.db.prepare("INSERT INTO events (at, kind, agent_id, provider, detail) VALUES (?, ?, ?, ?, ?)");
    for (let event = this.waitingEvents[0]; event; event = this.waitingEvents[0]) {
      insert.run(event.at, event.kind, event.agentId, event.provider, event.detail);
      this.waitingEvents.shift();
    }
  }

  /** What cannot be written now is written with the next event or transaction. */
  private writeEventsAfterTransaction(): void {
    if (this.waitingEvents.length === 0) return;
    try {
      this.writeEvents();
    } catch (error) {
      console.error("[staff-level-paseo] cannot record pacing events yet", error);
    }
  }

  firstEventDay(): string | null {
    return (this.db.prepare("SELECT date(MIN(at) / 1000, 'unixepoch') AS day FROM events").get() as { day: string | null }).day;
  }

  pacingByDay(sinceDay: string): PacingDayCounts[] {
    const days = new Map<string, PacingDayCounts>();
    const day = (key: string): PacingDayCounts => {
      const existing = days.get(key);
      if (existing) return existing;
      const created: PacingDayCounts = { day: key, events: {}, autoCompactions: 0, manualCompactions: 0, heartbeats: 0, calls: 0, tokens: 0 };
      days.set(key, created);
      return created;
    };
    const events = this.db.prepare(`
      SELECT date(at / 1000, 'unixepoch') AS day, kind, COUNT(*) AS n FROM events
      WHERE date(at / 1000, 'unixepoch') >= ? GROUP BY day, kind
    `).all(sinceDay) as Array<{ day: string; kind: string; n: number }>;
    for (const row of events) day(row.day).events[row.kind] = row.n;
    const compactions = this.db.prepare(`
      SELECT date(at / 1000, 'unixepoch') AS day, trigger, COUNT(*) AS n FROM compactions
      WHERE date(at / 1000, 'unixepoch') >= ? GROUP BY day, trigger
    `).all(sinceDay) as Array<{ day: string; trigger: string; n: number }>;
    for (const row of compactions) {
      if (row.trigger === "auto") day(row.day).autoCompactions += row.n;
      else day(row.day).manualCompactions += row.n;
    }
    const heartbeats = this.db.prepare(`
      SELECT date(at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM tools
      WHERE tool LIKE '%create_heartbeat' AND date(at / 1000, 'unixepoch') >= ? GROUP BY day
    `).all(sinceDay) as Array<{ day: string; n: number }>;
    for (const row of heartbeats) day(row.day).heartbeats = row.n;
    const calls = this.db.prepare(`
      SELECT day, COUNT(*) AS n, SUM(input + output + cache_write_5m + cache_write_1h) AS tokens FROM messages
      WHERE day >= ? GROUP BY day
    `).all(sinceDay) as Array<{ day: string; n: number; tokens: number }>;
    for (const row of calls) Object.assign(day(row.day), { calls: row.n, tokens: row.tokens });
    return [...days.values()].sort((a, b) => b.day.localeCompare(a.day));
  }

  recordCall(path: string, kind: TranscriptKind, call: ToolCall): void {
    const { id, at, subagent } = call;
    const { command, tools, commands, toolAlone, commandAlone } = understood(call);
    this.addCall.run(path, id, at, call.tool, command, call.skill, subagent ? 1 : 0, subagent?.type ?? null, subagent?.model ?? null);
    // An earlier version can have found other names in the same call.
    this.forgetTools.run(path, id, `${id}:`, `${id};`);
    this.forgetShellCommands.run(path, id, `${id}:`, `${id};`);
    for (const [index, tool] of tools.entries()) {
      // Version 10 wrote Codex calls under their plain id, and those rows must not be counted again.
      const toolId = index === 0 && kind !== "claude" ? id : `${id}:${index}`;
      this.addTool.run(path, at, tool, toolId, toolAlone ? id : null);
    }
    for (const [index, name] of commands.entries()) {
      this.addShellCommand.run(path, at, name, `${id}:${index}`, commandAlone ? id : null);
    }
  }

  recordOutcome(path: string, { id, endedAt, durationMs, failed, subagent }: CallOutcome): void {
    this.endCall.run({
      $path: path,
      $id: id,
      $endedAt: endedAt,
      $durationMs: durationMs,
      $failed: failed === null ? null : Number(failed),
      $type: subagent?.type ?? null,
      $model: subagent?.model ?? null,
    });
  }

  recordTurn(path: string, { id, startedAt, endedAt, durationMs, outcome, model }: TurnRecord): void {
    const at = startedAt ?? (endedAt === null ? 0 : endedAt - (durationMs ?? 0));
    this.addTurn.run({
      $path: path, $id: id, $at: at, $startedAt: startedAt, $endedAt: endedAt, $durationMs: durationMs, $outcome: outcome, $model: model,
    });
  }

  fileCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM files").get() as { n: number }).n;
  }

  usageForSessions(sessionIds: string[], sinceMs = 0): SessionUsage[] {
    if (sessionIds.length === 0) return [];
    return this.usage(`f.session_id IN (${sessionIds.map(() => "?").join(", ")}) AND m.at >= ?`, [...sessionIds, sinceMs]);
  }

  usageAfter(sinceMs: number): SessionUsage[] {
    return this.usage("m.at >= ?", [sinceMs]);
  }

  activeHours(sessionIds: string[], sinceMs: number): number {
    if (sessionIds.length === 0) return 0;
    const row = this.db.prepare(`
      SELECT COUNT(DISTINCT m.at / 3600000) AS n FROM messages m JOIN files f ON f.path = m.path
      WHERE f.session_id IN (${sessionIds.map(() => "?").join(", ")}) AND m.at >= ?
    `).get(...sessionIds, sinceMs) as { n: number };
    return row.n;
  }

  latestCall(sessionIds: string[]): number | null {
    if (sessionIds.length === 0) return null;
    const row = this.db.prepare(`
      SELECT MAX(m.at) AS at FROM messages m JOIN files f ON f.path = m.path
      WHERE f.session_id IN (${sessionIds.map(() => "?").join(", ")})
    `).get(...sessionIds) as { at: number | null };
    return row.at;
  }

  sessionPaths(sessionId: string): Array<{ path: string; kind: TranscriptKind }> {
    return this.db.prepare("SELECT path, kind FROM files WHERE session_id = ?").all(sessionId) as Array<{ path: string; kind: TranscriptKind }>;
  }

  contextTrend(sessionId: string, sampleSize: number): ContextTrend {
    const compaction = this.db.prepare(`
      SELECT MAX(c.at) AS at FROM compactions c JOIN files f ON f.path = c.path
      WHERE f.session_id = ? AND f.agent = 'main'
    `).get(sessionId) as { at: number | null };
    const since = compaction.at ?? 0;
    const recent = this.db.prepare(`
      SELECT m.input + m.cache_read + m.cache_write_5m + m.cache_write_1h AS context
      FROM messages m JOIN files f ON f.path = m.path
      WHERE f.session_id = ? AND m.agent = 'main' AND m.at > ?
      ORDER BY m.at DESC LIMIT ?
    `).all(sessionId, since, sampleSize) as Array<{ context: number }>;
    const calls = this.db.prepare(`
      SELECT COUNT(*) AS n FROM messages m JOIN files f ON f.path = m.path
      WHERE f.session_id = ? AND m.agent = 'main' AND m.at > ?
    `).get(sessionId, since) as { n: number };
    const newest = recent[0]?.context ?? null;
    const oldest = recent[recent.length - 1]?.context ?? null;
    return {
      lastCompactionAt: compaction.at,
      callsSinceCompaction: calls.n,
      growthPerCall: newest !== null && oldest !== null && recent.length > 1 ? (newest - oldest) / (recent.length - 1) : null,
    };
  }

  private usage(where: string, parameters: Array<string | number>): SessionUsage[] {
    const rows = this.db.prepare(`
      SELECT f.session_id, f.kind, f.cwd, m.vendor, m.model, m.skill, m.agent,
        SUM(m.input) AS input, SUM(m.output) AS output, SUM(m.cache_read) AS cache_read,
        SUM(m.cache_write_5m) AS cache_write_5m, SUM(m.cache_write_1h) AS cache_write_1h,
        SUM(m.recorded_cost) AS recorded_cost, COUNT(*) AS calls
      FROM messages m JOIN files f ON f.path = m.path
      WHERE ${where}
      GROUP BY f.session_id, f.kind, f.cwd, m.vendor, m.model, m.skill, m.agent, COALESCE(m.recorded_cost, 0) > 0
    `).all(...parameters) as unknown[] as MessageRow[];
    return rows.map((row) => ({
      sessionId: row.session_id,
      kind: row.kind,
      cwd: row.cwd,
      vendor: row.vendor,
      model: row.model,
      skill: row.skill,
      agent: row.agent,
      tokens: {
        input: row.input,
        output: row.output,
        cacheRead: row.cache_read,
        cacheWrite5m: row.cache_write_5m,
        cacheWrite1h: row.cache_write_1h,
      },
      recordedCostUsd: row.recorded_cost,
      calls: row.calls,
    }));
  }

  uses(sinceMs: number): Use[] {
    const rows = this.db.prepare(ALL_USES).all({ $since: sinceMs }) as unknown[] as UseRow[];
    return rows.map((row) => ({
      kind: row.kind,
      name: row.name,
      at: row.at,
      sessionId: row.session_id,
      transcript: row.transcript,
      durationMs: row.duration_ms,
      failed: row.failed === null ? null : row.failed === 1,
      model: row.model,
    }));
  }

  activeSessions(sinceMs: number): Array<{ sessionId: string; transcript: TranscriptKind }> {
    return this.db.prepare(`
      SELECT DISTINCT f.session_id AS sessionId, f.kind AS transcript FROM files f WHERE f.path IN (
        SELECT path FROM messages WHERE at >= $since UNION SELECT path FROM tools WHERE at >= $since
        UNION SELECT path FROM calls WHERE at >= $since UNION SELECT path FROM turns WHERE at >= $since
      )
    `).all({ $since: sinceMs }).map((row) => ({ ...row })) as Array<{ sessionId: string; transcript: TranscriptKind }>;
  }

  /** The first and last command line with this text in it, taken literally. */
  mention(literal: string): Mention | null {
    const row = this.db.prepare("SELECT MIN(at) AS firstAt, MAX(at) AS lastAt FROM calls WHERE at > 0 AND instr(command, ?) > 0")
      .get(literal) as { firstAt: number | null; lastAt: number | null };
    return row.firstAt === null || row.lastAt === null ? null : { firstAt: row.firstAt, lastAt: row.lastAt };
  }

  /**
   * From when every recorded command line is there as a whole. Version 10 kept only program names, and a
   * transcript that was gone at the upgrade, whose file is still marked to be read, has nothing more.
   */
  commandLinesSince(): number | null {
    const { gone, first } = this.db.prepare(`
      SELECT (SELECT MAX(at) FROM (
          SELECT MAX(m.at) AS at FROM messages m JOIN files f ON f.path = m.path WHERE f.size < 0
          UNION ALL SELECT MAX(t.at) FROM tools t JOIN files f ON f.path = t.path WHERE f.size < 0
        )) AS gone,
        (SELECT MIN(at) FROM calls WHERE at > 0 AND command IS NOT NULL) AS first
    `).get() as { gone: number | null; first: number | null };
    if (first === null || gone === null) return first;
    return Math.max(first, gone + 1);
  }

  attributedUses(sinceMs: number): AttributedUse[] {
    const rows = this.db.prepare(`
      SELECT 'skill' AS kind, m.skill AS name, f.session_id AS sessionId, 1 AS calls, MIN(m.at) AS firstAt, MAX(m.at) AS lastAt
        FROM messages m JOIN files f ON f.path = m.path WHERE m.skill <> ? AND m.at >= ? GROUP BY m.skill, f.session_id
      UNION ALL
      SELECT 'subagent', m.agent, f.session_id, COUNT(DISTINCT m.path), MIN(m.at), MAX(m.at)
        FROM messages m JOIN files f ON f.path = m.path WHERE m.agent <> ? AND m.at >= ? GROUP BY m.agent, f.session_id
    `).all(NO_SKILL, sinceMs, MAIN_AGENT, sinceMs);
    return rows.map((row) => ({ ...row })) as unknown[] as AttributedUse[];
  }

  /** Turns of agents, not of their subagents, whose time is inside those turns. */
  turnsAfter(sinceMs: number): SessionTurn[] {
    const rows = this.db.prepare(`
      SELECT f.session_id AS sessionId, f.kind AS transcript, t.at, t.duration_ms AS durationMs, t.outcome, t.model
      FROM turns t JOIN files f ON f.path = t.path WHERE f.agent = ? AND t.at >= ?
    `).all(MAIN_AGENT, sinceMs);
    return rows.map((row) => ({ ...row })) as unknown[] as SessionTurn[];
  }

  close(): void {
    if (this.inTransaction) this.db.exec("ROLLBACK");
    this.inTransaction = false;
    this.writeEventsAfterTransaction();
    this.db.close();
  }
}
