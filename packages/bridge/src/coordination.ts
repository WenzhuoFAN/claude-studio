// Explicitly shared facts and aggregate execution metrics. Never store prompts or replies in the metrics.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assign, type RankingContext } from "./ranking.js";
import { type Observation, observations, updateObservation } from "./outcomes.js";
import { normalizeUsage } from "./usage.js";
import { underLock } from "./board.js";
import { LOG_DIR, type AgentResult } from "./runner.js";

const board = process.env.MAO_BOARD_PATH;
const project = board ? path.dirname(board) : undefined;
const contextFile = process.env.MAO_LOG_DIR ? path.join(LOG_DIR, "context.json") : undefined;
const projectFile = project ? path.join(project, "shared.json") : undefined;
const directory = process.env.MAO_PERFORMANCE_DIR || project || (process.env.MAO_LOG_DIR ? LOG_DIR : undefined);
const metricsFile = directory ? path.join(directory, "metrics.json") : undefined;
const local = new Map<string, Map<string, unknown>>();

function read<T>(file: string | undefined, kind: string): Map<string, T> {
  if (!file) return new Map(local.get(kind)) as Map<string, T>;
  try {
    return new Map(Object.entries(JSON.parse(readFileSync(file, "utf8"))));
  } catch (e: any) {
    if (e.code === "ENOENT") return new Map();
    throw e;
  }
}
async function update<T>(file: string | undefined, kind: string, edit: (map: Map<string, T>) => void) {
  const commit = () => {
    const map = read<T>(file, kind);
    edit(map);
    if (!file) {
      local.set(kind, map);
      return;
    }
    const tmp = file + "." + process.pid + ".tmp";
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(map)), { mode: 0o600 });
    renameSync(tmp, file);
  };
  if (!file) return commit();
  mkdirSync(path.dirname(file), { recursive: true });
  await underLock(file + ".lock", commit);
}

export async function setContext(key: string, value: string) {
  const shared = key.startsWith("project:");
  if (shared && !projectFile) throw new Error("项目共享需要项目看板");
  await update<string>(shared ? projectFile : contextFile, "context", (map) => {
    if (value) map.set(key, value);
    else map.delete(key);
    if (map.size > 40) throw new Error("共享条目最多 40 项，请先删除过时条目");
  });
  return "已更新 " + key;
}
export function getContext(keys?: string[]) {
  const map = read<string>(contextFile, "context");
  if (projectFile) for (const [k, v] of read<string>(projectFile, "shared")) map.set(k, v);
  if (!keys?.length) return JSON.stringify([...map.keys()]);
  return keys
    .map((k) => {
      if (!map.has(k)) throw new Error("缺少共享条目 " + k);
      return k + " = " + map.get(k);
    })
    .join("\n");
}

export interface Stats {
  completed: number;
  failed: number;
  approved: number;
  rejected: number;
  seconds: number;
  uncachedTokens: number;
  measured: number;
  failedUncachedTokens?: number;
  failedMeasured?: number;
  cachedTokens?: number;
  missingCalls?: number;
  blocked?: number;
  cancelled?: number;
  verified?: number;
  verificationFailed?: number;
}
export function stats() {
  return read<Stats>(metricsFile, "stats");
}
export const observe = (id: string, change: Partial<Observation>) => updateObservation(directory, underLock, id, change);
export function record(who: string, r?: AgentResult, approval?: boolean, signal?: "blocked" | "cancelled" | "verified" | "verificationFailed" | "verificationStale") {
  return update<Stats>(metricsFile, "stats", (m) => {
    const s: Stats = m.get(who) ?? { completed: 0, failed: 0, approved: 0, rejected: 0, seconds: 0, uncachedTokens: 0, measured: 0 };
    if (signal === "verificationStale") s.verified = Math.max(0, (s.verified ?? 0) - 1);
    else if (signal) s[signal] = (s[signal] ?? 0) + 1;
    else if (approval !== undefined) approval ? s.approved++ : s.rejected++;
    else if (r) {
      if (r.ok) {
        s.completed++;
        s.seconds += r.durationSec;
      } else s.failed++;
      const u = normalizeUsage(r.usage);
      if (u?.cachedInputTokens !== undefined) s.cachedTokens = (s.cachedTokens ?? 0) + u.cachedInputTokens;
      if (u?.totalTokens === undefined || u.missingCalls) s.missingCalls = (s.missingCalls ?? 0) + (r.usage?.missingCalls || 1);
      else {
        const nonCached = u.totalTokens - (u.cachedInputTokens ?? 0);
        if (r.ok) {
          s.measured++;
          s.uncachedTokens += nonCached;
        } else {
          s.failedMeasured = (s.failedMeasured ?? 0) + 1;
          s.failedUncachedTokens = (s.failedUncachedTokens ?? 0) + nonCached;
        }
      }
    }
    m.set(who, s);
  });
}

export function rankingContext(queue: string[], live?: Record<string, string>): RankingContext {
  const result: RankingContext = {
    strategy: process.env.MAO_STRATEGY ?? "balanced",
    deliveryRanking: process.env.MAO_DELIVERY_RANKING !== "0",
    quota: {},
    queue,
    history: observations(directory),
    stats: new Map(),
    now: Date.now(),
  };
  try {
    result.quota = { ...JSON.parse(process.env.MAO_QUOTAS ?? "{}"), ...live };
  } catch {
    result.quota = live ?? {};
  }
  try {
    result.stats = stats();
  } catch {
    /* Never expand candidates when old metrics are unreadable. */
  }
  return result;
}
export function choose(ids: string[], queue: string[]) {
  const choices = ids.map((who) => ({ who, kind: "read" as const, model: "", adapter: "legacy" }));
  return assign([{ choices }], rankingContext(queue))[0].who;
}

// Only rank equally qualified candidates explicitly supplied by the lead.
export function previousChoice(ids: string[], queue: string[], env: RankingContext) {
  const { strategy, stats: history, quota } = env;
  const score = (id: string) => {
    const s = history.get(id);
    const load = queue.filter((w) => w === id).length;
    const cost = quota[id] === "少" ? 2 : quota[id] === "多" ? 0 : quota[id] === "按量付费" ? 1.5 : 1;
    const time = s?.completed ? Math.min(4, s.seconds / s.completed / 60) : 1;
    const tokens = s?.measured ? Math.min(4, s.uncachedTokens / s.measured / 10000) : 1;
    // Smooth small samples. Failed executions and rejected proposals are different signals.
    const quality = s ? (4 * s.failed) / (s.completed + s.failed + 3) + (3 * s.rejected) / (s.approved + s.rejected + 3) : 0;
    if (strategy === "speed") return load * 4 + time + quality;
    if (strategy === "economy") return cost * 3 + tokens + load + quality;
    return load * 2 + cost + time / 2 + tokens / 2 + quality;
  };
  return [...ids].sort((a, b) => score(a) - score(b))[0];
}
