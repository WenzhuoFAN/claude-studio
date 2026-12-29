// A worker may leave a compiler running. Never use its live workspace as a
// proposal. Keep immutable bytes or an independently verified private file.
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { digest } from "./snapshot.js";

export type Content = Buffer | { file: string; length: number; hash: string };
const memoryBudget = 64 * 1024 ** 2;
let resident = 0; // shared by all pending proposals in this bridge process

export class ReviewStorage {
  constructor(private readonly register: (dir: string) => void) {}
  private held = 0;
  dir?: string;

  async store(data: Buffer, hash: string): Promise<Content> {
    if (resident + data.length <= memoryBudget) {
      resident += data.length;
      this.held += data.length;
      return data;
    }
    if (!this.dir) {
      this.dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "studio-review-")));
      this.register(this.dir);
    }
    const file = path.join(this.dir, randomBytes(12).toString("hex"));
    await writeFile(file, data, { flag: "wx", mode: 0o600 });
    return { file, length: data.length, hash };
  }

  release(data?: Content) {
    if (!data) return;
    if (Buffer.isBuffer(data)) {
      resident -= data.length;
      this.held -= data.length;
    } else {
      try {
        if (realpathSync(path.dirname(data.file)) === this.dir) unlinkSync(data.file);
      } catch { /* whole-directory cleanup retries after the last decision */ }
    }
  }

  // Also rolls back a partially collected proposal.
  close() {
    resident -= this.held;
    this.held = 0;
    return this.dir;
  }
}

export function loadContent(data: Content): Buffer {
  if (Buffer.isBuffer(data)) return data;
  const st = lstatSync(data.file, { throwIfNoEntry: false });
  if (st?.isFile() && st.nlink === 1 && st.size === data.length && realpathSync(data.file) === data.file) {
    const bytes = readFileSync(data.file);
    if (digest(bytes) === data.hash) return bytes;
  }
  throw new Error("磁盘暂存文件已丢失或发生变化，不能读取或写回");
}

type Item = { path: string; size: number };
const formatSize = (size: number) => size < 1024 ? size + " 字节" :
  size < 1024 ** 2 ? (size / 1024).toFixed(1) + " KiB" : (size / 1024 ** 2).toFixed(1) + " MiB";
const largest = (items: Item[]) => items.sort((a, b) => b.size - a.size || a.path.localeCompare(b.path)).slice(0, 3);
const describe = (items: Item[]) => largest(items).map(i => i.path + "（" + formatSize(i.size) + "）").join("、");

export function storageNotice(changes: { path: string; to?: Content }[]) {
  const files = changes.filter(c => c.to).map(c => ({ path: c.path, size: c.to!.length }));
  const folders = new Map<string, number>();
  let total = 0;
  for (const f of files) {
    total += f.size;
    const dir = f.path.split("/")[0];
    if (dir !== f.path) folders.set(dir, (folders.get(dir) ?? 0) + f.size);
  }
  const dirs = describe([...folders].map(([dir, size]) => ({ path: dir + "/", size })));
  return `本次待审文件共 ${formatSize(total)}。为保持 64 MiB 内存预算，部分文件已暂存到磁盘，可按文件审查。最大文件为 ${describe(files)}` +
    (dirs ? "。占用最多的目录为 " + dirs : "");
}

// These files exceed the hard snapshot limits. Move only those files (no
// extra copy, no unchanged source tree) outside the disposable workspace.
// They are never read as trusted proposals or automatically written back.
export class OutputRecovery {
  dir?: string;
  constructor(private readonly register: (dir: string) => void) {}
  private count = 0;
  private reasons = new Set<string>();
  private top: Item[] = [];

  keep(cwd: string, rel: string, size: number, reason: string) {
    const from = path.join(cwd, rel);
    const st = lstatSync(from);
    if (!st.isFile() || st.nlink !== 1 || st.size !== size || realpathSync(from) !== from)
      throw new Error("隔离文件路径已变化：" + rel);
    if (!this.dir) {
      this.dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "studio-recovery-")));
      this.register(this.dir);
    }
    const to = path.join(this.dir, rel);
    mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    if (realpathSync(path.dirname(to)) !== path.dirname(to)) throw new Error("恢复目录已变化");
    renameSync(from, to);
    this.count++;
    this.reasons.add(reason);
    this.top = largest([...this.top, { path: rel, size }]);
  }

  get warning() {
    return this.dir && this.count ? `${[...this.reasons].join("、")}，${this.count} 个文件未送审，已单独保留在临时目录 ${this.dir}。请及时取回并核对。最大文件为 ${describe(this.top)}` : "";
  }
}
