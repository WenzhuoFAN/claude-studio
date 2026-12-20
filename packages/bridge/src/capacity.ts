import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { DispatchStore, alive, legacyLeases, type Lease, type StoredTask } from "./dispatchStore.js";
import type { DuplicateConflict, LeaseHolder, WaitReason } from "./delivery.js";
import { findConflicts, normPath, overlaps, readBoard, withBoardView, type Board, type Conflict } from "./board.js";

function activeLeases(dir = process.env.MAO_CAPACITY_DIR) {
  if (!dir) return [];
  const leases = legacyLeases(dir);
  if (existsSync(path.join(dir, "dispatch.sqlite"))) {
    const store = new DispatchStore(dir);
    try {
      for (const job of store.active()) if (job.lease && alive(job.pid)) leases.push(job.lease);
      leases.push(...store.resumeLeases());
    } finally {
      store.close();
    }
  }
  return leases;
}

export function activeWorkers(dir = process.env.MAO_CAPACITY_DIR) {
  return activeLeases(dir).filter((l) => !l.review).map((l) => l.who);
}

/** Called under the board lock by manual claim_files / wait_for_files. The
 * reverse path takes locks in the same order (board, then dispatch DB). */
export function leaseConflicts(project: string, me: string, paths: string[]): Conflict[] {
  const conflicts: Conflict[] = [];
  const leases = activeLeases().filter(l => l.runId !== me && l.writes.length);
  if (!leases.length) return conflicts;
  const root = canonical(path.resolve(project));
  for (const lease of leases) {
    for (const target of lease.writes) {
      const claim = normPath(target, root);
      for (const p of paths) if (overlaps(p, claim)) conflicts.push({
        path: p, heldBy: lease.runId || lease.id, title: lease.leader || lease.who, claim,
        reason: (lease.review ? "待审查 " : "委派中 ") + lease.id,
      });
    }
  }
  return conflicts;
}

function overlap(a: string, b: string) {
  const inside = (x: string, dir: string) => x.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
  return a === b || inside(a, b) || inside(b, a);
}

// Resolve through the nearest existing ancestor, even for a newly proposed file.
function canonical(file: string): string {
  let current = file;
  while (!existsSync(current) && path.dirname(current) !== current) current = path.dirname(current);
  const full = path.resolve(realpathSync(current), path.relative(current, file));
  return process.platform === "linux" ? full : full.toLowerCase();
}

/** A glob cannot safely reserve a literal '*' file. Lock its nearest fixed
 * directory, and bind that same scope when recording the recovery snapshot. */
export function lockScope(input: string) {
  const normalized = input.replaceAll("\\", "/");
  const star = normalized.indexOf("*");
  return star < 0 ? normalized : normalized.slice(0, normalized.lastIndexOf("/", star) + 1) || ".";
}

export function writeTargets(cwd: string, paths: string[] | undefined) {
  return (paths ?? []).map((p) => canonical(path.resolve(cwd, lockScope(p))));
}

export function intentKey(project: string, cwd: string, task: string, mode: string, targets: string[], context: string) {
  const signature = targets.map(p => canonical(path.resolve(cwd, p.replaceAll("\\", "/"))));
  return createHash("sha256").update(JSON.stringify([canonical(path.resolve(project)), canonical(path.resolve(cwd)),
    mode, [...new Set(signature)].sort(), task.replace(/\r\n/g, "\n").trim(), context])).digest("hex");
}

export function conflict(a: { desktop: boolean; writes: string[] }, b: { desktop: boolean; writes: string[] }) {
  return (a.desktop && b.desktop) || a.writes.some((x) => b.writes.some((y) => overlap(x, y)));
}

// Staged output can be wider than writePaths. Keep every actual file reserved
// while under review, but defer to an existing writer or earlier proposal when
// approving a file that wasn't declared. The merge still checks its base hash.
export function mergeConflicts(store: DispatchStore, dir: string, id: string, paths: string[]) {
  const job = store.get(id);
  if (!job?.lease?.review || job.pid !== process.pid) throw new Error("审查租约已失效");
  const blockers = [...legacyLeases(dir), ...store.resumeLeases(job.runId)].flatMap(l => l.writes);
  const priorProposals: string[] = [];
  const declared = writeTargets(job.cwd, job.writePaths);
  for (const other of store.active()) {
    if (other.id === id || !other.lease || !alive(other.pid)) continue;
    if (!other.lease.review) blockers.push(...other.lease.writes);
    else {
      blockers.push(...writeTargets(other.cwd, other.writePaths));
      if (other.queuedAt < job.queuedAt || (other.queuedAt === job.queuedAt && other.id < id))
        priorProposals.push(...other.lease.writes);
    }
  }
  const root = canonical(job.project);
  const board = process.env.MAO_BOARD_PATH && readBoard(process.env.MAO_BOARD_PATH);
  const targets = writeTargets(job.cwd, paths);
  return new Set(paths.filter((_, i) => blockers.some(w => overlap(w, targets[i])) ||
    (!declared.some(w => overlap(w, targets[i])) && priorProposals.some(w => overlap(w, targets[i]))) ||
    (board && findConflicts(board, job.runId, [normPath(targets[i], root)]).length)));
}

export function reserve(store: DispatchStore, dir: string, job: StoredTask, lease: Lease) {
  const admit = (board?: Board) => store.transaction((): { waitReason?: WaitReason; conflict?: DuplicateConflict } => {
    store.reap();
    const tasks = store.active().filter((t) => t.id !== job.id);
    const first = job.intent && tasks.find((t) => t.intent === job.intent && (t.lease || t.queuedAt < job.queuedAt ||
      (t.queuedAt === job.queuedAt && t.id < job.id)));
    const duplicate = first
      ? { taskId: first.id, leader: first.leader, runId: first.runId, paths: first.writePaths }
      : job.intent && store.recent(job.intent);
    if (duplicate && duplicate.taskId !== job.id) {
      return { conflict: { kind: "duplicate", holder: duplicate, completed: !first } };
    }
    const active = [...legacyLeases(dir), ...store.resumeLeases(job.runId), ...tasks.flatMap((t) => t.lease ? [t.lease] : [])];
    const running = active.filter((l) => !l.review);
    const writer = active.find((l) => conflict(l, { ...lease, desktop: false }));
    const claim = board && findConflicts(board, job.runId, lease.writes.map(w => normPath(w, canonical(job.project))))[0];
    let waitReason: WaitReason | undefined;
    if (writer) {
      const holder: LeaseHolder | undefined = writer.runId ? {
        taskId: writer.id, leader: writer.leader ?? "claude", runId: writer.runId,
        paths: job.writePaths.filter((_, i) => writer.writes.some((w) => overlap(w, lease.writes[i]))),
      } : undefined;
      waitReason = { kind: "external_files", ...(holder ? { holder } : {}) };
    } else if (claim) {
      waitReason = { kind: "external_files", holder: { source: "claim", taskId: "", leader: claim.title,
        runId: claim.heldBy, paths: [claim.claim] } };
    } else if (lease.desktop && running.some((l) => l.desktop)) waitReason = { kind: "desktop" };
    else if (running.some((l) => l.who === lease.who)) waitReason = { kind: "member", agentId: lease.who };
    else if (running.length >= Math.min(lease.limit, ...running.map((l) => l.limit))) waitReason = { kind: "capacity" };
    store.save({ ...job, state: waitReason ? "queued" : "running", waitReason, lease: waitReason ? undefined : lease });
    return { waitReason };
  });
  const board = process.env.MAO_BOARD_PATH;
  return board && job.runId && lease.writes.length ? withBoardView(board, admit) : admit();
}
