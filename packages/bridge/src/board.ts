// Project board: shared state for all conversations of one project, so they can see each
// other, claim files and leave notes. The file lives in the app's data dir (never in the
// user's project folder) and is guarded by a lock file. Shared by the bridge and the app.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface Claim {
  path: string; // normalized, relative to the project folder, forward slashes; may contain * / **
  reason: string;
  at: number;
}

export interface ConvState {
  title: string;
  goal: string;
  status: "running" | "waiting" | "done" | "failed" | "stopped" | "interrupted";
  planStep: string;
  claims: Claim[];
  waitingFor?: { conversationId: string; paths: string[]; since: number };
  startedAt: number;
  updatedAt: number;
}

export interface Note {
  id: string;
  from: string; // conversation id, or "app"
  to: string; // conversation id or "all"
  kind: "note" | "decision";
  text: string;
  at: number;
}

export interface Board {
  conversations: Record<string, ConvState>;
  notes: Note[];
  /** per conversation: id of the last note it has read */
  readUpTo: Record<string, number>;
}

const empty = (): Board => ({ conversations: {}, notes: [], readUpTo: {} });

// The desktop must never block its event loop waiting for a different process.
// Acquire with the same protocol as the bridge, then finish the small transaction synchronously.
export async function underLock<T>(lock: string, fn: () => T): Promise<T> {
  const deadline = Date.now() + 10000;
  for (;;) {
    let fd: number;
    try {
      fd = openSync(lock, "wx");
    } catch (err: any) {
      if (err.code !== "EEXIST" || Date.now() >= deadline) throw err;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 15000) unlinkSync(lock);
      } catch { /* released */ }
      await new Promise(resolve => setTimeout(resolve, 25));
      continue;
    }
    try { return fn(); }
    finally {
      closeSync(fd);
      try { unlinkSync(lock); } catch { /* released */ }
    }
  }
}

const queue = new Map<string, Promise<unknown>>();
/** Hold the same lock as claim_files while admitting a writer, without
 * rewriting the board on every poll. Fail closed on a malformed board. */
export function withBoardView<T>(boardPath: string, fn: (board: Board) => T) {
  mkdirSync(path.dirname(boardPath), { recursive: true });
  return underLock(boardPath + ".lock", () => fn(readStored(boardPath)));
}

export function updateBoardAsync<T>(boardPath: string, fn: (b: Board) => T): Promise<T> {
  const prev = queue.get(boardPath) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() => {
      mkdirSync(path.dirname(boardPath), { recursive: true });
      return underLock(boardPath + ".lock", () => transact(boardPath, fn));
    })
    .finally(() => {
      if (queue.get(boardPath) === next) queue.delete(boardPath);
    });
  queue.set(boardPath, next);
  return next;
}

// Older boards may lack a whole section, but malformed entries must neither
// reach the renderer nor be mistaken for a fresh, writable board.
function readStored(boardPath: string): Board {
  if (!existsSync(boardPath)) return empty();
  const raw = JSON.parse(readFileSync(boardPath, "utf8"));
  const record = (x: unknown) => !!x && typeof x === "object" && !Array.isArray(x);
  const b: Board = { ...empty(), ...raw };
  if (
    !record(raw) ||
    !record(b.conversations) ||
    !record(b.readUpTo) ||
    !Array.isArray(b.notes) ||
    !Object.values(b.conversations).every((c) => Array.isArray(c?.claims) && c.claims.every((x) => typeof x?.path === "string")) ||
    !b.notes.every((n) => typeof n?.text === "string" && Number.isFinite(n.at)) ||
    !Object.values(b.readUpTo).every(Number.isFinite)
  )
    throw new Error("项目看板格式损坏，已保留原文件");
  return b;
}

// Do not replace unreadable project state with an empty board on a failed read.
function transact<T>(boardPath: string, fn: (b: Board) => T): T {
  const b = readStored(boardPath);
  const result = fn(b);
  if (b.notes.length > 300) b.notes = b.notes.slice(-300);
  const tmp = boardPath + ".tmp";
  writeFileSync(tmp, JSON.stringify(b, null, 2));
  renameSync(tmp, boardPath);
  return result;
}

export function readBoard(boardPath: string): Board {
  try {
    return readStored(boardPath);
  } catch {
    return empty();
  }
}

/** Normalize a path to project-relative, forward slashes, lower case (Windows is case-insensitive). */
export function normPath(p: string, projectDir: string): string {
  let s = String(p).trim().replace(/\\/g, "/");
  if (!s) return "";
  const root = path.resolve(projectDir).replace(/\\/g, "/").replace(/\/$/, "").toLowerCase();
  s = path.posix.normalize(s).replace(/\/$/, "").toLowerCase();
  if (s.startsWith(root + "/")) s = s.slice(root.length + 1);
  return s === "." || s === root ? "**" : s;
}

/** Outside the project folder (normPath leaves such a path absolute): no other conversation of it is concerned. */
export const outside = (p: string) => !p || p.startsWith("/") || p.startsWith("..") || /^[a-z]:/.test(p);

function globRe(g: string): RegExp {
  let re = "";
  for (const token of g.match(/\*\*\/|\*\*|\*|[^*]+/g) ?? []) {
    if (token === "**/") re += "(?:.*/)?";
    else if (token === "**") re += ".*";
    else if (token === "*") re += "[^/]*";
    else re += token.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + re + "$");
}

/** Do two claim patterns overlap? (exact, glob match, or one is a directory prefix of the other) */
export function overlaps(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.includes("*") && globRe(a).test(b)) return true;
  if (b.includes("*") && globRe(b).test(a)) return true;
  if (b.startsWith(a + "/") || a.startsWith(b + "/")) return true;
  if (a.includes("*") && b.includes("*")) {
    const pa = a.split("*")[0];
    const pb = b.split("*")[0];
    return pa.startsWith(pb) || pb.startsWith(pa);
  }
  return false;
}

export interface Conflict {
  path: string;
  heldBy: string;
  title: string;
  claim: string;
  reason: string;
}

/** Claims of *other* active conversations that overlap the given paths. */
export function findConflicts(b: Board, me: string, paths: string[]): Conflict[] {
  const out: Conflict[] = [];
  for (const [cid, c] of Object.entries(b.conversations)) {
    if (cid === me || !(c.status === "running" || c.status === "waiting")) continue;
    for (const p of paths)
      for (const cl of c.claims) if (overlaps(p, cl.path)) out.push({ path: p, heldBy: cid, title: c.title, claim: cl.path, reason: cl.reason });
  }
  return out;
}

export function addNote(b: Board, from: string, to: string, kind: Note["kind"], text: string) {
  const at = Math.max(Date.now(), (b.notes.at(-1)?.at ?? 0) + 1); // in order, even within a millisecond
  b.notes.push({ id: Math.random().toString(36).slice(2, 10), from, to, kind, text, at });
}

export function unreadNotes(b: Board, me: string): Note[] {
  const seen = b.readUpTo[me] ?? 0;
  return b.notes.filter((n) => n.at > seen && n.from !== me && (n.to === me || n.to === "all"));
}
