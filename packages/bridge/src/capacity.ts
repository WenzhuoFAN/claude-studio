import { mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import path from "node:path";
import { underLock } from "./board.js";

interface Lease {
  id: string;
  pid: number;
  who: string;
  desktop: boolean;
  writes: string[];
  limit: number;
  review?: boolean;
}
function live(dir: string): Lease[] {
  try {
    const all: Lease[] = JSON.parse(readFileSync(path.join(dir, "leases.json"), "utf8"));
    return all.filter((l) => {
      if (!Number.isSafeInteger(l.pid) || l.pid < 1) return false;
      try {
        process.kill(l.pid, 0);
        return true;
      } catch (e: any) {
        return e.code !== "ESRCH";
      }
    });
  } catch (e: any) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
}

export function activeWorkers(dir = process.env.MAO_CAPACITY_DIR) {
  return dir
    ? live(dir)
        .filter((l) => !l.review)
        .map((l) => l.who)
    : [];
}

function overlap(a: string, b: string) {
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}

export function writeTargets(cwd: string, paths: string[] | undefined) {
  return (paths ?? []).map((p) => {
    const absolute = path.resolve(cwd, p.replace(/[\\/]\*\*$/, ""));
    return process.platform === "linux" ? absolute : absolute.toLowerCase();
  });
}

export function conflict(a: { desktop: boolean; writes: string[] }, b: { desktop: boolean; writes: string[] }) {
  return (a.desktop && b.desktop) || a.writes.some((x) => b.writes.some((y) => overlap(x, y)));
}

/** One private directory per active profile. The short filesystem transaction
 * never spans model work. A crashed bridge leaves a dead PID, not a stuck lock. */
export async function reserve(dir: string, job: Omit<Lease, "pid">) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "leases.json");
  const commit = (rows: Lease[]) => {
    const temp = file + "." + process.pid + ".tmp";
    writeFileSync(temp, JSON.stringify(rows), { mode: 0o600 });
    renameSync(temp, file);
  };
  return underLock(file + ".lock", () => {
    const active = live(dir);
    const running = active.filter((l) => !l.review);
    if (
      running.length >= Math.min(job.limit, ...running.map((l) => l.limit)) ||
      running.some((l) => l.who === job.who) ||
      active.some((l) => conflict(l, job))
    )
      return;
    commit([...active, { ...job, pid: process.pid }]);
    const mine = (l: Lease) => l.id === job.id && l.pid === process.pid;
    return {
      release: () => underLock(file + ".lock", () => commit(live(dir).filter((l) => !mine(l)))),
      // Keep only the declared file reservation until the proposal is dealt with.
      holdWrites: () => underLock(file + ".lock", () => commit(live(dir).map((l) => (mine(l) ? { ...l, review: true, desktop: false } : l)))),
    };
  });
}
