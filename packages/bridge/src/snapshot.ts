// One manifest for ordinary change reports and isolated copies. Never silently truncate it.
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, mkdir, readdir, readFile, lstat } from "node:fs/promises";
import path from "node:path";

import { digest, skipEntry } from "./verification.js";
export { digest, skipEntry };
export type Snapshot = Map<string, string>;

export class SnapshotLimitError extends Error {
  constructor(reason: string) {
    super(`超过隔离副本限制：${reason}。未写入项目，请指定更小的工作目录或拆分任务。`);
  }
}

export const MAX_FILE_BYTES = 32 * 1024 ** 2;
const MAX_FILES = 60000;
const MAX_BYTES = 1024 ** 3;
function sizeLimit(size: number, total: number) {
  if (size > MAX_FILE_BYTES) return "单文件超过 32 MiB";
  if (total > MAX_BYTES) return "总计超过 1 GiB";
}
function checkSize(rel: string, size: number, total: number) {
  const reason = sizeLimit(size, total);
  if (reason) throw new SnapshotLimitError(rel + " " + reason);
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

// A program can remove files while a plain report walks the project. A copy
// or a proposal must be complete instead, so there it stays an error.
const vanished = (err: unknown) => (err as NodeJS.ErrnoException)?.code === "ENOENT";

/** Limit both open descriptors and outstanding reads, even in a single huge directory.
 * A plain change report reads contents only within the limits of a copy. Beyond
 * that a file is recorded by its metadata, and the second report must record it
 * the same way: pass the first one as baseline. */
export async function snapshot(
  root: string,
  copyTo?: string,
  isolated = false,
  include?: (rel: string, dir: boolean) => boolean,
  baseline?: Snapshot,
  recover?: (rel: string, size: number, reason: string) => void,
): Promise<Snapshot> {
  const plain = !copyTo && !isolated;
  // Only a finished, isolated workspace can opt in to per-file recovery.
  const overflow = isolated && !copyTo ? recover : undefined;
  const originals: string[] = [];
  const added: string[] = [];
  const dirs: string[] = [];
  const walk = async (dir: string) => {
    const entries = await readdir(path.join(root, dir), { withFileTypes: true }).catch((err) => {
      if (plain && dir && vanished(err)) return [];
      throw err;
    });
    for (const e of entries) {
      if (skipEntry(e.name, e.isDirectory())) continue;
      const rel = dir ? dir + "/" + e.name : e.name;
      if (copyTo && include && !include(rel, e.isDirectory())) continue;
      if (path.join(root, rel) === copyTo) continue;
      if (e.isDirectory()) {
        if (copyTo) dirs.push(rel);
        await walk(rel);
      } else if (e.isFile()) {
        // Do not let a directory full of new artifacts displace an edit to a
        // file that was in the copy. The baseline itself fits MAX_FILES.
        (overflow && baseline?.has(rel) ? originals : added).push(rel);
        if ((copyTo || isolated) && originals.length + added.length > MAX_FILES) {
          const reason = "文件数量超过 6 万个";
          if (!overflow) throw new SnapshotLimitError(reason);
          const extra = added.pop()!;
          const st = await lstat(path.join(root, extra));
          if (!st.isFile() || st.nlink !== 1) throw new Error("隔离任务不能提交链接或特殊文件：" + extra);
          overflow(extra, st.size, reason);
        }
      } else if (isolated && !copyTo) throw new Error("隔离任务不能提交链接或特殊文件：" + rel);
    }
  };
  await walk("");
  const files = originals.length ? originals.concat(added) : added;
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
  let reads = 0;
  for (let i = 0; i < files.length; i += 12) {
    // Reserve space in path order, independent of which lstat finishes first.
    const batchFiles = files.slice(i, i + 12);
    const stats = overflow ? await Promise.all(batchFiles.map(rel => lstat(path.join(root, rel), { bigint: true }))) : undefined;
    const batch = await Promise.allSettled(
      batchFiles.map(async (rel, j) => {
        const full = path.join(root, rel);
        const st = stats?.[j] ?? await lstat(full, { bigint: true });
        if (isolated && !copyTo && st.nlink !== 1n) throw new Error("隔离任务不能提交硬链接：" + rel);
        if (!st.isFile()) throw new Error("文件类型发生变化 " + rel);
        const key = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
        if (plain) {
          const known = baseline?.get(rel);
          const large = known === undefined ? reads >= MAX_FILES || bytes + Number(st.size) > MAX_BYTES : known.startsWith("stat:");
          if (large || st.size > MAX_FILE_BYTES) {
            snap.set(rel, "stat:" + key);
            return;
          }
          // Files with a known digest count too, or each report would read further into a huge project.
          reads++;
          bytes += Number(st.size);
          const cached = fingerprints.get(full);
          if (cached?.key === key) {
            snap.set(rel, cached.hash);
            return;
          }
        } else {
          if (overflow) {
            const reason = sizeLimit(Number(st.size), bytes + Number(st.size));
            if (reason) {
              // An earlier edit may have consumed the remaining budget. Never
              // retain an unchanged original in the recovery directory.
              const original = baseline?.get(rel);
              if (original && st.size <= MAX_FILE_BYTES && await hashFile(full, Number(st.size)) === original) {
                snap.set(rel, original);
                return;
              }
              return overflow(rel, Number(st.size), reason);
            }
          } else checkSize(rel, Number(st.size), bytes + Number(st.size));
          bytes += Number(st.size);
        }
        const dest = copyTo ? path.join(copyTo, rel) : full;
        if (copyTo) await copyFile(full, dest, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
        const fp = await hashFile(dest, Number(st.size));
        if (plain) {
          if (fingerprints.size >= MAX_FILES) fingerprints.clear();
          fingerprints.set(full, { key, hash: fp });
        }
        snap.set(rel, fp);
      }),
    );
    for (const r of batch) if (r.status === "rejected" && !(plain && vanished(r.reason))) throw r.reason;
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
