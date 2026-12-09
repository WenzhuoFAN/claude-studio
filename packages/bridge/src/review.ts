// DeepSeek's changes wait for review. Before a DeepSeek delegation the project folder's files are stored
// (content-addressed, each version once); afterwards its changes are collected as a change set and the
// folder is put back as it was, so nothing unreviewed stays in the project. The lead (or a member it asks)
// reviews the diff and calls review_changes: approve writes the change set into the folder — only into files
// nobody touched since (compare-and-swap; a conflict is reported, not overwritten) — reject drops it.
// When another delegation ran at the same time the folder is NOT put back (its edits would be lost too):
// the change set is then reviewed in place, and reject restores DeepSeek's files (again only where unchanged).
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const SKIP = new Set([".git", "node_modules", "dist", "build", "out", "target", ".venv", "venv", "__pycache__", ".next", ".turbo", ".cache", "coverage", ".gradle", ".idea", ".DS_Store"]);
const MAX_FILE = 10 * 1024 * 1024;
const MAX_FILES = 30000;
const STORE = path.join(os.tmpdir(), "claude-studio-review");

type Manifest = Map<string, string>; // relPath -> sha1
/** per folder: relPath -> "size:mtime" -> sha1, so unchanged files are not hashed again */
const statCache = new Map<string, Map<string, { key: string; sha: string }>>();

const blobPath = (sha: string) => path.join(STORE, sha.slice(0, 2), sha);
function putBlob(full: string, sha: string) {
  const p = blobPath(sha);
  if (existsSync(p)) return;
  mkdirSync(path.dirname(p), { recursive: true });
  copyFileSync(full, p);
}
const readBlob = (sha: string) => readFileSync(blobPath(sha));
const sha1 = (b: Buffer) => createHash("sha1").update(b).digest("hex");

/** Hash (and store) every file of the folder. null when the folder is too big to stage. */
function scan(root: string, store: boolean): Manifest | null {
  const cache = statCache.get(root) ?? new Map<string, { key: string; sha: string }>();
  statCache.set(root, cache);
  const out: Manifest = new Map();
  let tooBig = false;
  const walk = (dir: string) => {
    if (tooBig) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (SKIP.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        let st;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        if (st.size > MAX_FILE) continue;
        const rel = path.relative(root, full).replace(/\\/g, "/");
        const key = `${st.size}:${st.mtimeMs}`;
        let sha = cache.get(rel)?.key === key ? cache.get(rel)!.sha : "";
        try {
          if (!sha) {
            sha = sha1(readFileSync(full));
            cache.set(rel, { key, sha });
          }
          if (store) putBlob(full, sha);
        } catch {
          continue;
        }
        out.set(rel, sha);
        if (out.size > MAX_FILES) {
          tooBig = true;
          return;
        }
      }
    }
  };
  walk(root);
  return tooBig ? null : out;
}

export interface Stage {
  root: string;
  before: Manifest | null;
  /** another delegation ran while this one did */
  overlapped: boolean;
}
export interface Change {
  path: string;
  kind: "added" | "modified" | "deleted";
  /** sha before (modified / deleted) */
  from?: string;
  /** sha after (added / modified) */
  to?: string;
}
export interface Pending {
  id: string;
  root: string;
  changes: Change[];
  /** true: the folder was put back, the change set waits; false: the changes are in the folder already */
  staged: boolean;
}

const pending = new Map<string, Pending>();
let nextId = 1;
const active = new Set<Stage>();
let othersRunning = 0;

/** Before DeepSeek starts. */
export function stageBefore(root: string): Stage {
  const s: Stage = { root, before: null, overlapped: othersRunning > 0 };
  try {
    s.before = scan(root, true);
  } catch {
    s.before = null;
  }
  active.add(s);
  return s;
}
/** Any other delegation starts / ends (to know whether DeepSeek's changes can be told apart). */
export function otherStarted() {
  othersRunning++;
  for (const s of active) s.overlapped = true;
}
export const otherEnded = () => {
  othersRunning = Math.max(0, othersRunning - 1);
};

/** After DeepSeek ended: collect its changes, put the folder back, return the review note (or ""). */
export function stageAfter(s: Stage): string {
  active.delete(s);
  if (!s.before) return "\n\n⚠ 项目文件夹太大（超过 3 万个文件），DeepSeek 的改动没能暂存审查，已直接写入项目。请务必检查它改过的文件。";
  const after = scan(s.root, true);
  if (!after) return "";
  const changes: Change[] = [];
  for (const [p, sha] of after) {
    const b = s.before.get(p);
    if (b === undefined) changes.push({ path: p, kind: "added", to: sha });
    else if (b !== sha) changes.push({ path: p, kind: "modified", from: b, to: sha });
  }
  for (const [p, sha] of s.before) if (!after.has(p)) changes.push({ path: p, kind: "deleted", from: sha });
  if (!changes.length) return "";
  changes.sort((a, b) => a.path.localeCompare(b.path));
  const staged = !s.overlapped;
  if (staged) for (const c of changes) restore(s.root, c);
  const id = `r${nextId++}`;
  pending.set(id, { id, root: s.root, changes, staged });
  const list = changes.map((c) => `  ${c.kind === "added" ? "+" : c.kind === "deleted" ? "-" : "~"} ${c.path}`).join("\n");
  return (
    `\n\n🔒 DeepSeek 的改动需要审查（审查编号 ${id}，${changes.length} 个文件）。` +
    (staged
      ? "改动已暂存，项目文件夹里还是原样；批准后才会写入。"
      : "这次委派期间还有别的成员在改文件，没法把它们分开，所以改动已经在项目里；拒绝时会把 DeepSeek 改过的文件恢复原样。") +
    `\n${list}\n` +
    // the instructions come before the diff / summary, so a long one can never push them out of view
    `审查后调用 review_changes({ id: "${id}", decision: "approve" 或 "reject", files?: [只批准/拒绝其中一部分], note: "原因" })。` +
    `只能由组长或副组长审查：组长自己审，需要第二意见时用 consult_deputy 把 diff 给副组长看；不要交给其他组员审。本轮结束前必须对每个审查编号做出决定；没决定的${staged ? "暂存改动会被丢弃" : "改动会保留在项目里"}。\n` +
    diffText(s.root, changes)
  );
}

function current(root: string, rel: string): string | null {
  try {
    return sha1(readFileSync(path.join(root, rel)));
  } catch {
    return null;
  }
}
function write(root: string, rel: string, sha: string | undefined) {
  const full = path.join(root, rel);
  if (!sha) {
    try {
      unlinkSync(full);
    } catch {
      /* already gone */
    }
    return;
  }
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, readBlob(sha));
}
/** Put a file back to its state before DeepSeek. */
const restore = (root: string, c: Change) => write(root, c.path, c.from);

/** review_changes: approve / reject a change set (or some of its files). */
export function review(id: string, decision: "approve" | "reject", files?: string[]): string {
  const p = pending.get(id);
  if (!p) return `没有待审的审查编号 ${id}（可能已经处理过）。待审：${[...pending.keys()].join("、") || "无"}`;
  const want = files?.length ? new Set(files.map((f) => f.replace(/\\/g, "/").replace(/^\.\//, ""))) : null;
  const picked = p.changes.filter((c) => !want || want.has(c.path));
  if (!picked.length) return `审查编号 ${id} 里没有这些文件。它包含：${p.changes.map((c) => c.path).join("、")}`;
  const done: string[] = [];
  const conflicts: string[] = [];
  for (const c of picked) {
    const now = current(p.root, c.path);
    if (decision === "approve" && p.staged) {
      // write only where the file is still what DeepSeek started from
      if (now !== (c.from ?? null) && now !== (c.to ?? null)) conflicts.push(c.path);
      else (write(p.root, c.path, c.to), done.push(c.path));
    } else if (decision === "reject" && !p.staged) {
      // put back only where the file is still DeepSeek's version
      if (now !== (c.to ?? null) && now !== (c.from ?? null)) conflicts.push(c.path);
      else (write(p.root, c.path, c.from), done.push(c.path));
    } else done.push(c.path); // approve in place / reject staged: nothing to write
  }
  p.changes = p.changes.filter((c) => !picked.includes(c));
  if (!p.changes.length) pending.delete(id);
  const verb = decision === "approve" ? "已批准并写入" : "已拒绝并丢弃";
  return (
    `${id}：${verb} ${done.length} 个文件${done.length ? "：" + done.join("、") : ""}。` +
    (conflicts.length ? `\n⚠ 冲突（这些文件在审查期间被别人改过，没有覆盖，请手动处理）：${conflicts.join("、")}` : "") +
    (p.changes.length ? `\n还剩 ${p.changes.length} 个文件待审：${p.changes.map((c) => c.path).join("、")}` : "")
  );
}

/** Review ids still open (for the end of a run). */
export const openReviews = () => [...pending.values()];

// ---------------------------------------------------------------- a small unified diff
function lines(root: string, sha: string | undefined): string[] | null {
  if (!sha) return [];
  const b = readBlob(sha);
  if (b.includes(0)) return null; // binary
  const l = b.toString("utf8").split(/\r?\n/);
  if (l.length && l[l.length - 1] === "") l.pop();
  return l;
}

function diffText(root: string, changes: Change[], limit = 8000): string {
  const rows: string[] = [];
  let full = "";
  let total = 0;
  for (const c of changes) {
    const a = lines(root, c.from);
    const b = lines(root, c.to);
    const binary = !a || !b;
    let text = `--- ${c.kind === "added" ? "/dev/null" : "a/" + c.path}\n+++ ${c.kind === "deleted" ? "/dev/null" : "b/" + c.path}\n`;
    let added = 0;
    let removed = 0;
    if (binary) text += "（二进制文件）\n";
    else {
      const body = hunks(a, b);
      text += body;
      for (const line of body.split("\n")) {
        if (line.startsWith("+")) added++;
        else if (line.startsWith("-")) removed++;
      }
    }
    total += text.length;
    if (total <= limit) full += text; // a small diff is shown as is; past the limit only the counts are kept
    if (c.kind === "deleted") rows.push(`${c.path}  (deleted)`);
    else if (c.kind === "added") rows.push(binary ? `${c.path}  (new file, binary)` : `${c.path}  (new file, ${added} lines)`);
    else rows.push(binary ? `${c.path}  (binary)` : `${c.path}  +${added} -${removed}`);
  }
  if (total <= limit) return `----- diff -----\n${full.trimEnd()}\n----- end diff -----`;
  // too long: list what changed instead of the full diff, and point at the stored copies
  return (
    `----- 改动摘要（diff 太长，没有完整列出）-----\n${rows.join("\n")}\n\n` +
    `diff 太长（共 ${total} 字），只列出文件和改动行数；需要细看时直接读暂存文件 ${STORE}（每个版本按内容的 sha1 存放：前两位是子目录名，文件名就是 sha1），或用 git diff 查看对应文件。`
  );
}

/** Line diff: common prefix / suffix trimmed, LCS on the rest (capped), hunks with 2 lines of context. */
function hunks(a: string[], b: string[]): string {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length;
  let eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) (ea--, eb--);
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
      if (A[i] === B[j]) (ops.push({ t: " ", l: A[i] }), i++, j++);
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
    else (flush(false), body.push(o.t + o.l));
  }
  flush(true);
  return `@@ -${Math.max(1, s - 1)} +${Math.max(1, s - 1)} @@\n${body.join("\n")}\n`;
}

/** Remove stored versions older than a week (called once per bridge start). */
export function pruneStore() {
  try {
    const cut = Date.now() - 7 * 86400_000;
    for (const d of readdirSync(STORE)) {
      const dir = path.join(STORE, d);
      for (const f of readdirSync(dir)) {
        const p = path.join(dir, f);
        if (statSync(p).atimeMs < cut && statSync(p).mtimeMs < cut) rmSync(p, { force: true });
      }
    }
  } catch {
    /* no store yet */
  }
}
