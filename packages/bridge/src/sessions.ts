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
  contextTokens: number;
  at: string;
}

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

export function pickSession(agentId: string, key: SessionKey): string | undefined {
  if (busy.has(agentId)) return undefined;
  const session = readStore().sessions[agentId];
  if (
    session?.cwd === path.resolve(key.cwd) && session.model === key.model && session.mode === key.mode &&
    session.contextTokens < Number(process.env.MAO_SESSION_MAX_TOKENS ?? 150000) &&
    typeof session.id === "string" && /^[\w-]{8,80}$/.test(session.id)
  ) return session.id;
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

export function saveSession(agentId: string, key: SessionKey, result: AgentResult): void {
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
          cwd: path.resolve(key.cwd),
          contextTokens: Number.isFinite(contextTokens) ? contextTokens : 0,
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
