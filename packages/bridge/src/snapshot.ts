// One manifest for ordinary change reports and isolated copies. Never silently truncate it.
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, mkdir, readdir, readFile, lstat } from "node:fs/promises";
import path from "node:path";

const SKIP = new Set([
  "node_modules",
  ".git",
  "dist",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  ".npm-cache",
  ".venv",
  "venv",
  "__pycache__",
  ".gradle",
  ".DS_Store",
]);
export type Snapshot = Map<string, string>;
export const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
export const skipEntry = (name: string) => SKIP.has(name);

export class SnapshotLimitError extends Error {
  constructor(reason: string) {
    super(`超过隔离副本限制：${reason}。未写入项目，请指定更小的工作目录或拆分任务。`);
  }
}

function checkSize(rel: string, size: number, total: number) {
  if (size > 32 * 1024 ** 2) throw new SnapshotLimitError(`${rel} 单文件超过 32 MiB`);
  if (total > 1024 ** 3) throw new SnapshotLimitError(`总计超过 1 GiB（${rel}）`);
}

// Reuse digests only for identical metadata on the same inode. Never use a cached
// fingerprint for a merge baseline, or for an isolated worker's output.
const fingerprints = new Map<string, { key: string; hash: string }>();
async function hashFile(file: string, size: number) {
  if (size <= 2 * 1024 ** 2) return digest(await readFile(file));
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

// Limit both open descriptors and outstanding reads, even in a single huge directory.
export async function snapshot(root: string, copyTo?: string, isolated = false, include?: (rel: string, dir: boolean) => boolean): Promise<Snapshot> {
  const files: string[] = [];
  const dirs: string[] = [];
  const walk = async (dir: string) => {
    const entries = await readdir(path.join(root, dir), { withFileTypes: true });
    for (const e of entries) {
      if (skipEntry(e.name)) continue;
      const rel = dir ? dir + "/" + e.name : e.name;
      if (copyTo && include && !include(rel, e.isDirectory())) continue;
      if (path.join(root, rel) === copyTo) continue;
      if (e.isDirectory()) {
        if (copyTo) dirs.push(rel);
        await walk(rel);
      } else if (e.isFile()) {
        files.push(rel);
        if ((copyTo || isolated) && files.length > 60000) throw new SnapshotLimitError("文件数量超过 6 万个");
      } else if (isolated && !copyTo) throw new Error("隔离任务不能提交链接或特殊文件：" + rel);
    }
  };
  await walk("");
  // Reject an oversized plan before copying any files. Recheck sizes during
  // the copy as a concurrent editor can still change a source file.
  if (copyTo) {
    let total = 0;
    for (let i = 0; i < files.length; i += 12) {
      const batch = files.slice(i, i + 12);
      const stats = await Promise.all(batch.map((rel) => lstat(path.join(root, rel))));
      for (const [j, st] of stats.entries()) {
        total += st.size;
        checkSize(batch[j], st.size, total);
      }
    }
    for (const rel of dirs) await mkdir(path.join(copyTo, rel));
  }
  const snap: Snapshot = new Map();
  let bytes = 0;
  for (let i = 0; i < files.length; i += 12) {
    const batch = await Promise.allSettled(
      files.slice(i, i + 12).map(async (rel) => {
        const full = path.join(root, rel);
        const st = await lstat(full, { bigint: true });
        if (isolated && !copyTo && st.nlink !== 1n) throw new Error("隔离任务不能提交硬链接：" + rel);
        if (!st.isFile()) throw new Error("文件类型发生变化 " + rel);
        const key = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
        const cached = !isolated && !copyTo ? fingerprints.get(full) : undefined;
        if (cached?.key === key) {
          snap.set(rel, cached.hash);
          return;
        }
        bytes += Number(st.size);
        if (copyTo || isolated) checkSize(rel, Number(st.size), bytes);
        const dest = copyTo ? path.join(copyTo, rel) : full;
        if (copyTo) await copyFile(full, dest, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
        const fp = await hashFile(dest, Number(st.size));
        if (!copyTo && !isolated) {
          if (fingerprints.size >= 60000) fingerprints.clear();
          fingerprints.set(full, { key, hash: fp });
        }
        snap.set(rel, fp);
      }),
    );
    for (const r of batch) if (r.status === "rejected") throw r.reason;
  }
  return snap;
}

export interface FileChanges {
  added: string[];
  modified: string[];
  deleted: string[];
}

export function diffSnapshots(before: Snapshot, after: Snapshot): FileChanges {
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  for (const [k, v] of after) {
    const b = before.get(k);
    if (b === undefined) added.push(k);
    else if (b !== v) modified.push(k);
  }
  for (const k of before.keys()) if (!after.has(k)) deleted.push(k);
  return { added: added.sort(), modified: modified.sort(), deleted: deleted.sort() };
}
