// Local performance observations shared by the desktop and the bridge. No task text,
// paths, user messages, tokens of authentication, command lines or model replies.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { underLock } from "./board.js";

export type TaskKind = "read" | "edit" | "test" | "desktop" | "discussion";
export interface Candidate {
  category?: import("./ranking.js").DeliveryKind;
  who: string;
  model: string;
  kind: TaskKind;
  adapter: string;
}
export interface Observation extends Candidate {
  id: string;
  at: number;
  seconds?: number;
  waitSeconds?: number;
  tokens?: number;
  cached?: number;
  partial?: boolean;
  ok?: boolean;
  reason?: "availability" | "environment" | "cancelled" | "dependency" | "execution";
  approved?: boolean;
  verified?: boolean;
  stale?: boolean;
  verdict?: boolean;
  firstFailed?: boolean;
  retryOf?: string;
  candidates?: number;
  legacyChoice?: string;
  rerouted?: boolean;
  collected?: boolean;
}

function parseRows(data: string): Observation[] {
  const rows = JSON.parse(data);
  if (!Array.isArray(rows)) throw new Error("派工记录格式无效");
  return rows.filter(x => x && typeof x.id === "string" && Number.isFinite(x.at));
}

export async function readProjectHistory(dir: string) {
  try { return parseRows(await readFile(path.join(dir, "dispatch-history.json"), "utf8")); }
  catch (e: any) {
    if (e.code === "ENOENT") return [];
    throw new Error("派工记录暂时无法读取，请检查本地数据后重试");
  }
}

export function observations(dir: string | undefined): Observation[] {
  if (!dir) return [];
  try {
    return parseRows(readFileSync(path.join(dir, "dispatch-history.json"), "utf8"));
  } catch {
    return [];
  }
}

export async function updateObservation(dir: string | undefined, lock: typeof underLock, id: string, change: Partial<Observation>) {
  if (!dir || !/^d[\da-f]{16}$/.test(id)) return;
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "dispatch-history.json");
  await lock(file + ".lock", () => {
    const rows = observations(dir);
    const i = rows.findIndex((x) => x.id === id);
    // A receipt, verdict and execution can race across processes. Merge by task ID.
    const old = i < 0 ? ({ id, at: Date.now() } as Observation) : rows.splice(i, 1)[0];
    const row = { ...old, ...change };
    if (change.verified === false || change.verdict === false || change.approved === false) row.firstFailed = true;
    const tmp = file + "." + process.pid + ".tmp";
    writeFileSync(tmp, JSON.stringify([...rows.slice(-1023), row]), { mode: 0o600 });
    renameSync(tmp, file);
  });
}
