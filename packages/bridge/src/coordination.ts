// Explicitly shared facts and aggregate execution metrics. Never store prompts or replies in the metrics.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { underLock } from "./board.js";
import { LOG_DIR, type AgentResult } from "./runner.js";

const board = process.env.MAO_BOARD_PATH;
const project = board ? path.dirname(board) : undefined;
const contextFile = process.env.MAO_LOG_DIR ? path.join(LOG_DIR, "context.json") : undefined;
const projectFile = project ? path.join(project, "shared.json") : undefined;
const metricsFile = project || process.env.MAO_LOG_DIR ? path.join(project ?? LOG_DIR, "metrics.json") : undefined;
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

interface Stats {
  completed: number;
  failed: number;
  approved: number;
  rejected: number;
  seconds: number;
  uncachedTokens: number;
  measured: number;
}
export function stats() {
  return read<Stats>(metricsFile, "stats");
}
export function record(who: string, r?: AgentResult, approval?: boolean) {
  return update<Stats>(metricsFile, "stats", (m) => {
    const s = m.get(who) ?? { completed: 0, failed: 0, approved: 0, rejected: 0, seconds: 0, uncachedTokens: 0, measured: 0 };
    if (approval !== undefined) approval ? s.approved++ : s.rejected++;
    else if (!r?.ok) s.failed++;
    else {
      s.completed++;
      s.seconds += r.durationSec;
      if (r.usage) {
        s.measured++;
        s.uncachedTokens += Math.max(0, (r.usage.totalTokens ?? (r.usage.inputTokens ?? 0) + (r.usage.outputTokens ?? 0)) - (r.usage.cachedInputTokens ?? 0));
      }
    }
    m.set(who, s);
  });
}

// Only rank equally qualified candidates explicitly supplied by the lead.
export function choose(ids: string[], queue: string[]) {
  const strategy = process.env.MAO_STRATEGY;
  let history: Map<string, Stats>, quota: Record<string, string>;
  try {
    history = stats();
    quota = JSON.parse(process.env.MAO_QUOTAS ?? "{}");
  } catch {
    return ids[0];
  }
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
