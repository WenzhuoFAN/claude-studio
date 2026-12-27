// Only a private copy is handed to the worker. Reject never writes to the source.
// Keep only bounded, immutable proposals in memory, never a shared store of project contents.
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { digest, diffSnapshots, snapshot, SnapshotLimitError, type Snapshot } from "./snapshot.js";
import { planPartial, planWorkspace } from "./workspace.js";
import { underLock } from "./board.js";
import { removeFolder } from "./removeFolder.js";
import type { FileReview } from "./delivery.js";

interface Stage {
  root: string;
  cwd: string;
  focus: string;
  narrowed: boolean;
  /** Largest items left out of a partial copy, empty for a complete one. */
  omitted: string;
  before: Snapshot;
  allowed?: (rel: string) => boolean;
}
interface Change {
  path: string;
  from?: string;
  to?: Buffer;
  mode?: number;
}
interface Pending {
  id: string;
  root: string;
  changes: Change[];
  files: FileReview[];
  progress?: (written: string[], complete: boolean) => void;
  collisions?: (paths: string[]) => Set<string>;
}
const pending = new Map<string, Pending>();
export const openReviews = () => [...pending.values()];
// The scheduler retains only this ledger, never the proposal buffers. Notify it
// inside the merge lock, including decisions that leave other files pending.
export function trackReview(id: string, progress: NonNullable<Pending["progress"]>, collisions?: Pending["collisions"]) {
  const p = pending.get(id);
  if (!p) return;
  p.progress = progress;
  p.collisions = collisions;
  return p.files;
}
const copies = new Set<string>();
export async function discardStage(s: { cwd: string }) {
  // A program the member left running can hold a file. That must not cost its work: cleanup() tries again at the end.
  await removeFolder(s.cwd).then(() => copies.delete(s.cwd), () => {});
}
function cleanup() {
  for (const cwd of copies)
    try {
      rmSync(cwd, { recursive: true, force: true });
    } catch {
      /* OS temp cleanup */
    }
}
process.once("exit", cleanup);
process.once("SIGTERM", () => process.exit(143));

/** Try the task's scope, then only its named paths, then as much of that as
 * fits. With shrink off, the first limit is reported to the caller instead. */
export async function stageBefore(dir: string, task = "", cancelled = () => false, allowed?: (rel: string) => boolean, shrink = true): Promise<Stage> {
  const root = realpathSync(dir);
  const plan = planWorkspace(dir, task);
  const prepare = async (step: "scope" | "named" | "partial"): Promise<Stage> => {
    if (cancelled()) throw new Error("已取消");
    const cwd = realpathSync(await mkdtemp(path.join(os.tmpdir(), "studio-work-")));
    copies.add(cwd);
    try {
      if (!path.relative(root, cwd).startsWith(".." + path.sep) && !path.isAbsolute(path.relative(root, cwd)))
        throw new Error("工作目录不能包含系统临时目录，请选择项目子目录");
      const scope = step === "scope" ? plan.includes : plan.narrower;
      const wanted = (rel: string, dir: boolean) => (!allowed || allowed(rel)) && scope(rel, dir);
      const partial = step === "partial" ? await planPartial(root, wanted, plan.named) : undefined;
      if (cancelled()) throw new Error("已取消");
      const before = await snapshot(root, cwd, true, (rel, dir) => !partial?.omitted.has(rel) && wanted(rel, dir));
      return { root, cwd, before, focus: plan.focus, narrowed: step !== "scope", omitted: partial?.summary ?? "", allowed };
    } catch (e) {
      await discardStage({ cwd });
      if (!(e instanceof SnapshotLimitError) || !shrink) throw e;
      if (step === "partial") throw new Error("自动缩小范围后仍" + e.message);
      return prepare(step === "scope" ? "named" : "partial");
    }
  };
  return prepare("scope");
}

/** Tell both the member and the lead what a reduced copy lacks. */
export function stageNote(s?: Pick<Stage, "narrowed" | "omitted">) {
  if (s?.omitted) return `项目超过副本限制，副本未包含 ${s.omitted}。需要其中的内容时，在任务里写明具体路径。`;
  return s?.narrowed ? "副本超限后已自动缩小范围重试。" : "";
}

export async function stageAfter(s: Stage) {
  try {
    if (realpathSync(s.cwd) !== s.cwd) throw new Error("隔离目录被替换");
    const after = await snapshot(s.cwd, undefined, true);
    const files = diffSnapshots(s.before, after);
    const changes: Change[] = [];
    let bytes = 0;
    for (const rel of [...files.added, ...files.modified, ...files.deleted]) {
      if (s.allowed && !s.allowed(rel)) throw new Error("隔离任务不能提交受保护的文件：" + rel);
      if (s.focus && !rel.startsWith(s.focus + "/")) throw new Error("改动超出本次隔离工作目录：" + rel);
      const c: Change = { path: rel, from: s.before.get(rel) };
      if (after.has(rel)) {
        const full = path.join(s.cwd, rel);
        c.to = await readFile(full);
        c.mode = (await stat(full)).mode & 0o777;
        if (digest(c.to) !== after.get(rel)) throw new Error("收集期间文件发生变化，请重试");
        bytes += c.to.length;
        if (bytes > 64 * 1024 ** 2) throw new Error("变更超过 64 MiB，已停止提交，请拆小任务");
      }
      changes.push(c);
    }
    if (!changes.length) return;
    const id = "r" + randomBytes(6).toString("hex");
    pending.set(id, { id, root: s.root, changes, files: changes.map(({ path }) => ({ path, status: "pending" })) });
    return { id, files, checks: checkChanges(changes) };
  } finally {
    await discardStage(s);
  }
}

// Preflight is data-only. Never execute any program in an unapproved copy.
function checkChanges(changes: Change[]) {
  const issues: string[] = [];
  for (const c of changes) {
    if (!c.to || c.to.includes(0)) continue;
    const text = c.to.toString("utf8");
    if (/^<<<<<<< .*$/m.test(text) && /^>>>>>>> .*$/m.test(text)) issues.push(c.path + " 可能含有未解决的合并标记");
    if (/\.json$/i.test(c.path) && !/(?:^|\/)(?:tsconfig|jsconfig)(?:\..*)?\.json$/i.test(c.path)) {
      try {
        JSON.parse(text.replace(/^\uFEFF/, ""));
      } catch {
        issues.push(c.path + " JSON 语法检查失败");
      }
    }
  }
  return issues;
}

// Never follow a link inserted since the copy was taken. Treat unreadable files as conflicts.
function current(root: string, rel: string) {
  if (realpathSync(root) !== root) throw new Error("project moved");
  let full = root;
  const parts = rel.split("/");
  for (const part of parts) {
    full = path.join(full, part);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isSymbolicLink() || (full === path.join(root, rel) ? !st.isFile() : !st.isDirectory())) throw new Error("path changed");
    if (st.isFile() && st.size > 32 * 1024 ** 2) throw new Error("file grew");
  }
  return readFileSync(full);
}

function apply(root: string, c: Change) {
  const full = path.join(root, c.path);
  const old = current(root, c.path);
  if (c.to && old?.equals(c.to)) return true;
  if ((old && digest(old)) !== c.from) return false;
  if (!c.to) unlinkSync(full);
  else {
    mkdirSync(path.dirname(full), { recursive: true });
    if (!old) writeFileSync(full, c.to, { flag: "wx", mode: c.mode });
    else {
      const tmp = full + ".studio-" + randomBytes(8).toString("hex");
      try {
        writeFileSync(tmp, c.to, { flag: "wx", mode: lstatSync(full).mode & 0o777 });
        const check = current(root, c.path);
        if (!check?.equals(old)) return false;
        renameSync(tmp, full);
      } finally {
        try {
          unlinkSync(tmp);
        } catch {
          /* renamed */
        }
      }
    }
  }
  return true;
}

export async function review(id: string, decision: "approve" | "reject", files?: string[]) {
  const p = pending.get(id);
  if (!p) throw new Error("没有待审的审查编号 " + id);
  // Root and subdirectory workers can propose the same file. Serialize their
  // approvals on the project board's own volume, independent of each CLI's TMPDIR.
  const board = process.env.MAO_BOARD_PATH;
  if (board) mkdirSync(path.dirname(board), { recursive: true });
  const lock = board ? board + ".merge.lock" : path.join(os.tmpdir(), "studio-merge-" + digest(Buffer.from(process.env.MAO_PROJECT_DIR || p.root)) + ".lock");
  return underLock(lock, () => {
    if (!pending.has(id)) throw new Error("这个审查已结束");
    const pick = new Set(files?.map((f) => f.replace(/\\/g, "/").replace(/^\.\//, "")));
    if (files && (!pick.size || [...pick].some((f) => !p.changes.some((c) => c.path === f)))) throw new Error("未选择文件或路径不在待审列表中");
    const conflicts: string[] = [];
    const done: string[] = [];
    const reserved = decision === "approve" ? p.collisions?.(p.changes.map(c => c.path)) : undefined;
    p.changes = p.changes.filter((c) => {
      if (files && !pick.has(c.path)) return true;
      if (decision === "approve") {
        try {
          if (reserved?.has(c.path) || !apply(p.root, c)) {
            conflicts.push(c.path);
            return true;
          }
        } catch {
          conflicts.push(c.path);
          return true;
        }
      }
      done.push(c.path);
      return false;
    });
    const complete = !p.changes.length;
    const decided = new Set(done);
    for (const file of p.files) {
      if (decided.has(file.path)) file.status = decision === "approve" ? "approved_written" : "rejected";
    }
    if (complete) pending.delete(id);
    if (done.length) p.progress?.(decision === "approve" ? done : [], complete);
    return {
      complete,
      approved: !p.files.some((f) => f.status === "rejected"),
      fileReviews: p.files.map((f) => ({ ...f })),
      conflicts,
      text:
        id +
        " 已" +
        (decision === "approve" ? "批准" : "拒绝") +
        " " +
        done.length +
        " 个文件 " +
        done.join("、") +
        (conflicts.length ? "。冲突，未覆盖，仍待审：" + conflicts.join("、") : "") +
        (p.changes.length ? "。还剩 " + p.changes.length + " 个文件待审" : ""),
    };
  });
}

export function reviewText(id: string, file?: string, offset = 0) {
  const p = pending.get(id);
  if (!p) throw new Error("无此审查编号");
  const lines = ["审查编号 " + id + "。仅在隔离副本内修改，调用 review_changes 批准或拒绝。"];
  if (file) {
    const c = p.changes.find((c) => c.path === file);
    if (!c) throw new Error("无此文件");
    if (!c.to) return "已删除";
    if (c.to.includes(0)) return "二进制文件，" + c.to.length + " 字节";
    const content = c.to.toString("utf8");
    return content.slice(offset, offset + 8000) + (content.length > offset + 8000 ? "\n下一页 offset=" + (offset + 8000) : "");
  }
  let shown = 0;
  for (const c of p.changes) {
    let summary = (!c.from ? "+ " : c.to ? "~ " : "- ") + c.path;
    if (c.to && c.to.length < 8000 && !c.to.includes(0) && shown < 8000) {
      try {
        const before = current(p.root, c.path);
        if ((before?.length ?? 0) < 8000 && !before?.includes(0)) {
          const a = before?.toString("utf8").split(/\r?\n/) ?? [];
          const b = c.to.toString("utf8").split(/\r?\n/);
          if (a.length + b.length < 2500) summary += "\n" + hunks(a, b);
        }
      } catch {
        summary += "（基线已变化）";
      }
    }
    shown += summary.length;
    lines.push(summary);
  }
  return lines.join("\n") + "\n未展开的文件请用 read_change(id, file, offset) 分页查看提案。";
}

function hunks(a: string[], b: string[]): string {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length;
  let eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) ea--, eb--;
  const A = a.slice(s, ea);
  const B = b.slice(s, eb);
  type Op = { t: " " | "-" | "+"; l: string };
  let ops: Op[] = [];
  if (A.length * B.length <= 4_000_000) {
    const n = A.length;
    const m = B.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (A[i] === B[j]) ops.push({ t: " ", l: A[i] }), i++, j++;
      else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push({ t: "-", l: A[i++] });
      else ops.push({ t: "+", l: B[j++] });
    }
    while (i < n) ops.push({ t: "-", l: A[i++] });
    while (j < m) ops.push({ t: "+", l: B[j++] });
  } else ops = [...A.map((l) => ({ t: "-" as const, l })), ...B.map((l) => ({ t: "+" as const, l }))];
  const ctxBefore = a.slice(Math.max(0, s - 2), s).map((l) => ({ t: " " as const, l }));
  const ctxAfter = a.slice(ea, ea + 2).map((l) => ({ t: " " as const, l }));
  const all = [...ctxBefore, ...ops, ...ctxAfter];
  // collapse long unchanged runs inside
  const body: string[] = [];
  let run: string[] = [];
  const flush = (last: boolean) => {
    if (run.length > 5 && !last) body.push(...run.slice(0, 2), "@@ …", ...run.slice(-2));
    else body.push(...run);
    run = [];
  };
  for (const o of all) {
    if (o.t === " ") run.push(" " + o.l);
    else flush(false), body.push(o.t + o.l);
  }
  flush(true);
  return `@@ -${Math.max(1, s - 1)} +${Math.max(1, s - 1)} @@\n${body.join("\n")}\n`;
}
