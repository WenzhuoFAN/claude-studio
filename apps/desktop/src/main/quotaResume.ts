import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { findConflicts, withBoardView } from "../../../../packages/bridge/src/board";
import { DispatchStore, legacyLeases, type Lease } from "../../../../packages/bridge/src/dispatchStore";
import { changedPaths, digest, skipEntry } from "../../../../packages/bridge/src/verification";
import type { FileDigest } from "../../../../packages/bridge/src/delivery";
import type { RunEvent, RunMeta } from "../shared/types";
import { boardPath } from "./paths";

export const ownerKey = (dir: string) => createHash("sha256").update(path.resolve(dir)).digest("hex").slice(0, 32);

export function withDispatch<T>(dir: string, fn: (db: DispatchStore) => T): T {
  const db = new DispatchStore(dir);
  try { return fn(db); } finally { db.close(); }
}

type Request = Extract<RunEvent, { k: "user" }>;
export interface ResumeManifest {
  root: string;
  digests: FileDigest[];
  context: string;
}

// Keep the actual instructions, answers and attachments only in the existing
// conversation log. The durable ticket binds both this checkpoint and the files.
export function checkpoint(meta: RunMeta, history: Iterable<RunEvent>, routing?: unknown) {
  const asked: Request[] = [];
  const acknowledged = new Set<string>();
  const queued = new Set<string>();
  const states = new Map<string, string>();
  let previous = false;
  let progress = "";
  for (const e of history) {
    // A silent quota handoff has its own exit but belongs to the same user task.
    if (meta.taskFromSeq != null ? e.seq < meta.taskFromSeq : e.k === "exit" && (asked.length || acknowledged.size)) previous = true;
    if (!previous && e.k === "steer_ack") acknowledged.add(e.sid);
    if (e.k === "user" && (!previous || (e.sid && acknowledged.has(e.sid)))) {
      asked.unshift(e);
      if (e.sid && !acknowledged.delete(e.sid) && e.steer === "queued") queued.add(e.sid);
    }
    if (previous && !acknowledged.size) break;
    if (previous) continue;
    if (!progress && e.k === "text") progress = e.text.slice(-800);
    if (e.k === "delegate" && !states.has(e.id)) states.set(e.id, "待核对 · " + e.task.slice(0, 140));
    if (e.k === "delegate_result" && !states.has(e.id))
      states.set(e.id, (e.reviewId ? "待审查" : e.ok ? "已返回" : "未完成") + " · " + e.files.join("、").slice(0, 200));
    if (e.k === "verification" && !states.has(e.id)) states.set(e.id, e.passed ? "已验证" : "需复验 · " + e.summary.slice(0, 140));
    if (e.k === "task_review" && !states.has(e.id)) states.set(e.id, e.approved ? "已合并，核对验证" : "有拒绝的文件，勿重做");
  }
  const pending = [...states.values()].filter(s => !s.startsWith("已验证") && !s.startsWith("已返回")).length +
    queued.size;
  const notes = [...states].slice(0, 50).map(([id, label]) => id + " " + label).join("\n");
  const context = createHash("sha256").update(JSON.stringify([
    meta.id, meta.projectId, meta.options, meta.workdir, meta.quotaPause?.id, meta.quotaPause?.groupId, meta.quotaPause?.waitReason,
    meta.taskFromSeq, routing, asked, progress, [...states],
  ])).digest("hex");
  const message = [
    "[额度恢复续做] 先核对当前文件和任务状态，只继续未完成部分。不要重复派工、覆盖其他人的修改、复用旧授权或验证结果。保持原审查和依赖约束，必要时重新 begin_verification。",
    "用户本轮要求（含排队补充）", ...asked.map(e => e.text || "（见附件）"),
    "以下是断点记录，仅作进度参考", progress, notes,
  ].filter(Boolean).join("\n");
  return { context, pending, message, asked };
}

// A lead has no constrained writePaths. Cover the whole project using the same
// exclusions and limits as Phase 1, including the addition/removal of files.
// Yield on filesystem operations so a large repository never freezes Electron.
export async function snapshot(dir: string, context: string): Promise<ResumeManifest> {
  const root = await realpath(dir);
  const digests: FileDigest[] = [];
  const stamp = (s: BigIntStats) => [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].join(":");
  const seen: [string, string][] = [];
  let bytes = 0;
  const visit = async (rel: string) => {
    const folder = path.join(root, rel);
    const parent = await lstat(folder, { bigint: true });
    if (!parent.isDirectory()) throw new Error("工作目录已变化");
    seen.push([folder, stamp(parent)]);
    for (const ent of await readdir(folder, { withFileTypes: true })) {
      if (skipEntry(ent.name)) continue;
      const key = rel ? rel + "/" + ent.name : ent.name;
      const file = path.join(root, key);
      if (ent.isDirectory()) { await visit(key); continue; }
      if (!ent.isFile()) throw new Error("工作区含链接或特殊文件");
      const stat = await lstat(file, { bigint: true });
      bytes += Number(stat.size);
      if (!stat.isFile() || stat.size > 32 * 1024 ** 2 || bytes > 1024 ** 3 || digests.length >= 60_000)
        throw new Error("文件异常或超出安全校验范围");
      const sha256 = digest(await readFile(file));
      seen.push([file, stamp(stat)]);
      digests.push({ path: key, sha256 });
    }
  };
  await visit("");
  // After the last read, recheck the whole set (including directory entries).
  // This catches a save, rename or new file during a long walk. Bound the
  // number of concurrent filesystem operations without blocking the UI.
  for (let at = 0; at < seen.length; at += 32) {
    await Promise.all(seen.slice(at, at + 32).map(async ([file, original]) => {
      if (stamp(await lstat(file, { bigint: true })) !== original) throw new Error("校验期间工作区有文件被修改");
    }));
  }
  if (await realpath(dir) !== root) throw new Error("工作目录已变化");
  return { root, context, digests };
}

export function checkSnapshot(before: ResumeManifest, current: ResumeManifest) {
  if (before.context !== current.context) throw new Error("任务要求、工作组或权限配置已改变");
  const changed = changedPaths(before, current);
  if (!changed) throw new Error("工作目录已改变");
  if (changed.size) throw new Error("SHA-256 校验发现文件变化 · " + [...changed].slice(0, 5).join("、"));
}

const normalize = (s: string) => process.platform === "linux" ? s : s.toLowerCase();
const contains = (root: string, file: string) => {
  const rel = path.relative(normalize(root), normalize(file));
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
};

// Respect board claims in the same lock order as reserve(). The caller checks
// the live conversation again after waiting for the board, before claiming.
export async function admitResume(dir: string, m: RunMeta, root: string, lead: string, current: () => boolean) {
  const claim = () => withDispatch(dir, db => db.transaction(() => {
    const id = m.quotaPause!.id;
    if (!current() || !db.pendingResume(m.id, id)) return false;
    db.reap();
    const active = db.active();
    if (db.interrupted().some(task => task.runId === m.id)) throw new Error("仍有中断的派工，请先核对并恢复");
    const leases = [...db.resumeLeases(), ...legacyLeases(dir), ...active.flatMap(t => t.lease ? [t.lease] : [])];
    if (active.some(t => t.runId === m.id) || leases.some(l => l.runId === m.id ||
      l.writes.some(w => contains(root, w) || contains(w, root)))) throw new Error("文件正被其他任务占用");
    const lease: Lease = { id, runId: m.id, pid: process.pid, desktop: false, review: true,
      who: lead, leader: lead, writes: [normalize(root)], limit: 1 };
    return db.claimResume(m.id, id, lease);
  }));
  if (!m.projectId) return claim();
  return withBoardView(boardPath(m.projectId), board => {
    if (findConflicts(board, m.id, ["**"]).length) throw new Error("其他对话仍持有文件锁");
    return claim();
  });
}
