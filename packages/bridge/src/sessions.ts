import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LOG_DIR, type AgentResult } from "./runner.js";

interface SessionKey {
  cwd: string;
  model: string;
  mode: string;
}

interface MemberSession extends SessionKey {
  id: string;
  compact?: boolean;
  sessionTotal?: number;
  usageCheckpoint?: AgentResult["usageCheckpoint"];
  /** prompt size of the session's last model call; 0 = unknown */
  contextTokens: number;
  contextWindow?: number;
  /** delegations in a row that continued this session */
  resumes?: number;
  at: string;
}

/** A session longer than this starts over (or 70% of the model's context window, if smaller). */
const MAX_CONTEXT = Number(process.env.MAO_SESSION_MAX_TOKENS ?? 200000);
/** Backstop when the length is unknown (agents that don't report it): start over after this many resumes in a row. */
const MAX_RESUMES = Number(process.env.MAO_SESSION_MAX_RESUMES ?? 8);

interface SessionStats {
  resumedRuns: number;
  savedTokensEstimate: number;
}

interface SessionStore extends SessionStats {
  sessions: Record<string, MemberSession>;
}

const file = path.join(LOG_DIR, "sessions.json");
const busy = new Map<string, { count: number; previous?: MemberSession }>();

function readStore(): SessionStore {
  const empty = { sessions: Object.create(null), resumedRuns: 0, savedTokensEstimate: 0 };
  try {
    const store = JSON.parse(readFileSync(file, "utf8")) as SessionStore;
    return {
      sessions: Object.assign(empty.sessions, store.sessions),
      resumedRuns: Number.isFinite(store.resumedRuns) ? store.resumedRuns : 0,
      savedTokensEstimate: Number.isFinite(store.savedTokensEstimate) ? store.savedTokensEstimate : 0,
    };
  } catch {
    return empty;
  }
}

export function sessionUsage(agentId: string, id: string) {
  const previous = readStore().sessions[agentId];
  if (previous?.id === id && previous.usageCheckpoint?.id === id) return previous.usageCheckpoint;
  return previous?.id === id && previous.sessionTotal !== undefined ? { id, total: previous.sessionTotal } : undefined;
}

export function pickSession(agentId: string, key: SessionKey): string | undefined {
  return pickSessionState(agentId, key)?.id;
}

export function pickSessionState(agentId: string, key: SessionKey): MemberSession | undefined {
  if (busy.has(agentId)) return undefined;
  const session = readStore().sessions[agentId];
  if (
    session?.cwd === path.resolve(key.cwd) && session.model === key.model && session.mode === key.mode &&
    session.contextTokens < Math.min(MAX_CONTEXT, session.contextWindow ? session.contextWindow * 0.7 : Infinity) &&
    (session.resumes ?? 0) < MAX_RESUMES &&
    typeof session.id === "string" && /^[\w-]{8,80}$/.test(session.id)
  ) return session;
  return undefined;
}

export function markBusy(agentId: string): void {
  const running = busy.get(agentId);
  if (running) running.count++;
  else busy.set(agentId, { count: 1, previous: readStore().sessions[agentId] });
}

export function markIdle(agentId: string): void {
  const running = busy.get(agentId);
  if (running && running.count > 1) running.count--;
  else busy.delete(agentId);
}

export function saveSession(agentId: string, key: SessionKey, result: AgentResult, compact = false): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const store = readStore();
    const previous = store.sessions[agentId];
    if (result.ok) {
      if (result.resumed) {
        store.resumedRuns++;
        // A concurrent fresh run may already have replaced the session that this run resumed.
        const resumed = [previous, busy.get(agentId)?.previous].find((session) => session && session.id === result.sessionId);
        if (resumed && Number.isFinite(resumed.contextTokens)) {
          store.savedTokensEstimate += Math.min(resumed.contextTokens, 30000);
        }
      }
      if (result.sessionId) {
        const contextTokens = result.contextTokens ?? 0;
        store.sessions[agentId] = {
          ...key,
          id: result.sessionId,
          ...(compact ? { compact: true } : {}),
          sessionTotal: result.sessionTotal,
          usageCheckpoint: result.usageCheckpoint,
          cwd: path.resolve(key.cwd),
          contextTokens: Number.isFinite(contextTokens) ? contextTokens : 0,
          ...(result.contextWindow ? { contextWindow: result.contextWindow } : {}),
          resumes: result.resumed && previous?.id === result.sessionId ? (previous.resumes ?? 0) + 1 : 0,
          at: new Date().toISOString(),
        };
      } else if (!result.resumed) return;
    } else {
      if (!previous) return;
      delete store.sessions[agentId];
    }
    mkdirSync(LOG_DIR, { recursive: true });
    writeFileSync(tmp, JSON.stringify(store, null, 2));
    renameSync(tmp, file);
  } catch {
    try { rmSync(tmp, { force: true }); } catch { /* Session storage is best-effort. */ }
  }
}

export function sessionStats(): SessionStats {
  const { resumedRuns, savedTokensEstimate } = readStore();
  return { resumedRuns, savedTokensEstimate };
}
