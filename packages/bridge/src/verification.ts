import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { FileDigest } from "./delivery.js";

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
export const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
// Do not exclude "build" in general: it often contains checked-in build scripts.
const swiftOutputs = new Set([".check", ".build", "DerivedData"]);
export const skipEntry = (name: string, directory = true) => SKIP.has(name) || (directory && swiftOutputs.has(name));

export interface InputSnapshot {
  revision: number;
  root: string;
  digests: FileDigest[];
  stamps: Map<string, { key: string; sha256: string }>;
}

// Only an idle refresh may reuse a digest. The test boundaries and the last
// check immediately before dispatch always read the actual bytes.
export function captureInputs(cwd: string, paths: string[], revision: number, cache?: InputSnapshot): InputSnapshot {
  const root = paths.length ? realpathSync(cwd) : "";
  const stamps: InputSnapshot["stamps"] = new Map();
  const files = new Map<string, string | null>();
  let bytes = 0;
  const visit = (rel: string) => {
    if (files.has(rel)) return;
    const full = path.join(root, rel);
    const stat = lstatSync(full, { bigint: true, throwIfNoEntry: false });
    if (!stat) {
      files.set(rel, null);
    } else if (stat.isDirectory()) {
      for (const e of readdirSync(full, { withFileTypes: true }))
        if (!skipEntry(e.name, e.isDirectory())) visit(rel ? rel + "/" + e.name : e.name);
    } else {
      if (!stat.isFile()) throw new Error("验证范围含链接或特殊文件");
      bytes += Number(stat.size);
      if (stat.size > 32 * 1024 ** 2 || bytes > 1024 ** 3 || files.size >= 60000) throw new Error("验证范围过大，请缩小任务范围");
      const key = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
      const prior = cache?.stamps.get(rel);
      const sha256 = prior?.key === key ? prior.sha256 : digest(readFileSync(full));
      stamps.set(rel, { key, sha256 });
      files.set(rel, sha256);
    }
  };
  for (const input of paths) {
    const value = input.replace(/[\\/]\*\*$/, "");
    const rel = path.relative(cwd, path.resolve(cwd, value)).split(path.sep).join("/");
    if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) throw new Error("验证路径超出工作目录");
    // lstat on the leaf alone would follow a replaced parent directory.
    let parent = root;
    for (const part of rel.split("/").slice(0, -1)) {
      parent = path.join(parent, part);
      const stat = lstatSync(parent, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw new Error("验证目录已改变");
    }
    visit(rel);
  }
  const digests = [...files].map(([path, sha256]) => ({ path, sha256 })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { root, revision, digests, stamps };
}

export function matches(a: Omit<InputSnapshot, "stamps">, b: Omit<InputSnapshot, "stamps">) {
  return a.revision === b.revision && a.root === b.root && a.digests.length === b.digests.length &&
    a.digests.every((file, i) => file.path === b.digests[i].path && file.sha256 === b.digests[i].sha256);
}

type DiskSnapshot = Pick<InputSnapshot, "root" | "digests">;
export function changedPaths(a: DiskSnapshot, b: DiskSnapshot) {
  if (a.root !== b.root) return;
  const before = new Map(a.digests.map((file) => [file.path, file.sha256]));
  const changed = new Set<string>();
  for (const file of b.digests) {
    if (before.get(file.path) !== file.sha256) changed.add(file.path);
    before.delete(file.path);
  }
  for (const path of before.keys()) changed.add(path);
  return changed;
}
