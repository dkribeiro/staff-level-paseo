import type { ReaderStatus } from "./opencode-spend";
import type { TranscriptKind } from "./transcripts";

export interface AgentTranscript {
  kind: "pi" | "omp";
  path: string;
  sessionId: string;
}

export interface IndexedAgent {
  id: string;
  /** Oldest first; the current session, when there is one, is last. */
  sessions: string[];
  currentSession: string | null;
  /** The providers of earlier sessions, where Paseo recorded them: a handoff changes the agent's own. */
  earlierProviders: ReadonlyMap<string, string>;
  /** Session files that Paseo handles name, which can lie outside the reader's session folders. */
  transcripts: AgentTranscript[];
  parentId: string | null;
  title: string;
  provider: string;
  lastActivityAt: number;
}

export interface AgentIndex {
  bySession: Map<string, IndexedAgent>;
  byId: Map<string, IndexedAgent>;
  children: Map<string, IndexedAgent[]>;
}

const PARENT_LABEL = "paseo.parent-agent-id";
const DISPLAY_NAMES = new Map([
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["opencode", "OpenCode"],
  ["pi", "Pi"],
  ["omp", "Oh My Pi"],
]);

type Fields = Record<string, unknown>;

function fieldsOf(value: unknown): Fields | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : null;
}

function stringField(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function transcriptOf(handle: Fields, agentProvider: string): AgentTranscript | null {
  const kind = stringField(handle.provider) ?? agentProvider;
  const path = stringField(handle.nativeHandle);
  const sessionId = stringField(handle.sessionId);
  return (kind === "pi" || kind === "omp") && path && sessionId ? { kind, path, sessionId } : null;
}

function agentFrom(value: unknown): IndexedAgent | null {
  const record = fieldsOf(value);
  if (!record) return null;
  const current = fieldsOf(record.persistence);
  const previous = Array.isArray(record.previousSessions) ? record.previousSessions.map(fieldsOf) : [];
  const currentSession = stringField(current?.sessionId);
  const id = stringField(record.id) ?? currentSession;
  if (!id) return null;
  const provider = stringField(record.provider) ?? "unknown";
  const sessions = new Set<string>();
  const earlierProviders = new Map<string, string>();
  for (const handle of previous) {
    const sessionId = stringField(handle?.sessionId);
    if (!sessionId || sessionId === currentSession) continue;
    sessions.add(sessionId);
    const itsProvider = stringField(handle?.provider);
    if (itsProvider) earlierProviders.set(sessionId, itsProvider);
  }
  if (currentSession) sessions.add(currentSession);
  return {
    id,
    sessions: [...sessions],
    currentSession,
    earlierProviders,
    transcripts: [...previous, current].flatMap((handle) => (handle && transcriptOf(handle, provider)) || []),
    parentId: stringField(fieldsOf(record.labels)?.[PARENT_LABEL]),
    title: stringField(record.title) ?? "(untitled)",
    provider,
    lastActivityAt: Date.parse(stringField(record.lastActivityAt) ?? "") || 0,
  };
}

export function indexAgents(records: readonly unknown[]): AgentIndex {
  const agents = records.flatMap((record) => agentFrom(record) ?? []);
  const bySession = new Map<string, IndexedAgent>();
  for (const agent of agents) {
    for (const session of agent.sessions) bySession.set(session, agent);
  }
  // A current session outranks another agent's memory of it.
  for (const agent of agents) {
    if (agent.currentSession) bySession.set(agent.currentSession, agent);
  }
  const byId = new Map<string, IndexedAgent>();
  const children = new Map<string, IndexedAgent[]>();
  for (const agent of agents) {
    agent.sessions = agent.sessions.filter((session) => bySession.get(session) === agent);
    byId.set(agent.id, agent);
    if (agent.parentId) children.set(agent.parentId, [...(children.get(agent.parentId) ?? []), agent]);
  }
  return { bySession, byId, children };
}

export function descendantsOf(index: AgentIndex, agentId: string): IndexedAgent[] {
  const found = new Map<string, IndexedAgent>();
  const queue = [...(index.children.get(agentId) ?? [])];
  for (let next = queue.shift(); next; next = queue.shift()) {
    if (next.id === agentId || found.has(next.id)) continue;
    found.set(next.id, next);
    queue.push(...(index.children.get(next.id) ?? []));
  }
  return [...found.values()];
}

/** Whose quota a call used. */
export function accountOf(kind: TranscriptKind, vendor: string): string {
  return vendor || kind;
}

export function displayName(provider: string): string {
  return DISPLAY_NAMES.get(provider) ?? provider;
}

/** The providers of agents active since then that no working reader counts. */
export function notCountedProviders(
  index: AgentIndex,
  sessionsWithSpend: ReadonlySet<string>,
  readers: ReadonlyMap<TranscriptKind, ReaderStatus>,
  since: number,
): string[] {
  const agents = [...index.byId.values()];
  const counted = new Set<string>();
  for (const [kind, status] of readers) {
    if (status === "ok") counted.add(kind);
  }
  // Only a current session tells which provider the spend came from.
  for (const agent of agents) {
    if (agent.currentSession && sessionsWithSpend.has(agent.currentSession)) counted.add(agent.provider);
  }
  const notCounted = new Set<string>();
  for (const agent of agents) {
    if (agent.lastActivityAt >= since && !counted.has(agent.provider)) notCounted.add(displayName(agent.provider));
  }
  return [...notCounted].sort();
}
