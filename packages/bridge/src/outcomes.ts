// Local performance observations shared by the desktop and the bridge. No task text,
// paths, user messages, tokens of authentication, command lines or model replies.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { underLock } from "./board.js";

export type TaskKind = "read" | "edit" | "test" | "desktop" | "discussion";
export interface Candidate {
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
  verdict?: boolean;
  firstFailed?: boolean;
  retryOf?: string;
  candidates?: number;
  legacyChoice?: string;
  rerouted?: boolean;
  collected?: boolean;
}

export function observations(dir: string | undefined): Observation[] {
  if (!dir) return [];
  try {
    const rows = JSON.parse(readFileSync(path.join(dir, "dispatch-history.json"), "utf8"));
    return Array.isArray(rows) ? rows.filter((x) => x && typeof x.id === "string" && Number.isFinite(x.at)) : [];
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
