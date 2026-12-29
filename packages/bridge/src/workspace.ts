import { lstatSync, realpathSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { MAX_FILE_BYTES, skipEntry } from "./snapshot.js";

// Use only paths in the lead's assignment. Shared notes and previous workers'
// summaries can mention unrelated directories.
function references(root: string, task: string) {
  const found = new Map<string, { rel: string; dir: string }>();
  const tokens = task.matchAll(/[\x60"“「']([^\x60"”」'\r\n]+)[\x60"”」']|[^\s\x60"'“”「」()[\]{}<>,;!?，。、；：！？（）【】]+/gu);
  for (const [token, quoted] of tokens) {
    let ref = (quoted ?? token).replace(/\\/g, "/").replace(/[.:]+$/, "").replace(/\/\*+$/, "");
    if (!ref || ref.length > 4096 || ref.includes("://") || ref.includes("\0") || ref.split("/").includes("..")) continue;
    if (!quoted && !ref.includes("/") && !path.extname(ref)) continue;
    if (path.isAbsolute(ref)) ref = path.relative(root, ref).split(path.sep).join("/");
    ref = ref.replace(/^\.\/|\/+$/g, "");
    const parts = ref.split("/");
    if (parts.some((part) => !part || part === "." || part === ".." || part.includes(":") || Buffer.byteLength(part) > 255 || skipEntry(part))) continue;
    if (found.has(ref)) continue;
    let dir = "";
    for (const [i, part] of parts.entries()) {
      const full = path.join(root, dir, part);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st) {
        // A planned file can have missing parents. Only use it if anchored
        // in an existing directory, never create a path from prose.
        if (dir) found.set(ref, { rel: dir + "/" + parts.slice(i).join("/"), dir });
        break;
      }
      if (!st.isDirectory() && (!st.isFile() || i !== parts.length - 1)) break;
      // lstat may accept different casing on macOS and Windows, but the
      // snapshot keys must match the spelling returned by readdir.
      const name = path.basename(realpathSync.native(full));
      if (skipEntry(name)) break;
      const rel = dir ? dir + "/" + name : name;
      if (st.isDirectory()) dir = rel;
      if (i === parts.length - 1) found.set(ref, { rel, dir });
    }
  }
  return [...found.values()];
}

const below = (rel: string, dir: string) => rel === dir || rel.startsWith(dir + "/");
const generated = new Set(["cache", "caches", "backup", "backups", ".pytest_cache", ".mypy_cache", ".ruff_cache"]);
const artifacts = /\.(?:bin|gguf|safetensors|onnx|dmg|iso|zip|tar|tar\.gz|tgz|7z)$/i;
const manifests = new Set(["package.json", "tsconfig.json", "pyproject.toml", "Cargo.toml", "go.mod", "pom.xml", "AGENTS.md", "CLAUDE.md"]);

export function planWorkspace(root: string, task: string) {
  const refs = references(root, task);
  // Only change the CLI's cwd when the lead names the directory itself.
  // File-only or cross-package requests keep their relative paths intact.
  const focus = refs.find((r) => r.rel === r.dir && refs.every((other) => below(other.rel, r.dir)))?.dir ?? "";
  // A task can name the package once and then refer to files within it.
  // Keep those inputs even if the full package exceeds the copy limit.
  if (focus) {
    for (const { rel, dir } of references(path.join(root, focus), task)) {
      refs.push({ rel: focus + "/" + rel, dir: path.posix.join(focus, dir) });
    }
  }
  const folders = [...new Set(refs.map((r) => r.dir).filter(Boolean))];
  const named = new Set(refs.map((r) => r.rel));
  const branches = new Set<string>();
  for (const { rel } of refs) {
    for (let parent = path.posix.dirname(rel); parent !== "."; parent = path.posix.dirname(parent)) branches.add(parent);
  }
  const includes = (rel: string, dir: boolean) => {
    if (!refs.length || branches.has(rel) || named.has(rel)) return true;
    if (!dir && !focus && manifests.has(path.posix.basename(rel))) return true;
    return folders.some((folder) => below(rel, folder));
  };
  const narrower = (rel: string, dir: boolean) => {
    if (named.has(rel) || branches.has(rel)) return true;
    if (dir ? generated.has(path.posix.basename(rel).toLowerCase()) : artifacts.test(rel)) return false;
    if (!refs.length) return true;
    return refs.some((r) => r.dir === r.rel && !branches.has(r.rel) && below(rel, r.rel));
  };
  return { focus, includes, narrower, named };
}

// Room for a partial copy. Kept below the hard limits, since a program can
// still add files between the plan and the copy.
const PARTIAL = { files: 50000, bytes: 768 * 1024 ** 2, entries: 500000, ms: 30000 };

interface Folder {
  rel: string;
  files: { rel: string; size: number }[];
  folders: Folder[];
  /** Eligible files in the whole tree. Infinity while part of it is unread. */
  count: number;
  bytes: number;
  oversized: boolean;
}

/** What to leave out so that the rest fits into a copy. Small folders are kept
 * whole, so a dump of build output cannot push out the sources beside it.
 * Files named in the task always stay: they alone can exceed the limits. */
export async function planPartial(
  root: string,
  include: (rel: string, dir: boolean) => boolean,
  named: Set<string>,
  limits = PARTIAL,
): Promise<{ omitted: Set<string>; summary: string }> {
  const top: Folder = { rel: "", files: [], folders: [], count: 0, bytes: 0, oversized: false };
  const queue = [top];
  const until = Date.now() + limits.ms;
  let entries = 0;
  let room = { files: limits.files, bytes: limits.bytes };
  // Named folders and the way to every named path exist in the copy, even if empty.
  const branches = new Set(named);
  for (const rel of named) for (let dir = path.posix.dirname(rel); dir !== "."; dir = path.posix.dirname(dir)) branches.add(dir);
  // Level by level, so that the entry limit cuts deep trees and not the
  // folders that happen to come later in the alphabet.
  for (const folder of queue) {
    if (folder.rel && !branches.has(folder.rel) && (entries >= limits.entries || Date.now() > until)) {
      folder.count = Infinity;
      continue;
    }
    const files: string[] = [];
    for (const e of await readdir(path.join(root, folder.rel), { withFileTypes: true })) {
      if (skipEntry(e.name)) continue;
      const rel = folder.rel ? folder.rel + "/" + e.name : e.name;
      if (!include(rel, e.isDirectory())) continue;
      entries++;
      if (e.isDirectory()) {
        const child: Folder = { rel, files: [], folders: [], count: 0, bytes: 0, oversized: false };
        folder.folders.push(child);
        queue.push(child);
      } else if (e.isFile()) files.push(rel);
    }
    for (let i = 0; i < files.length; i += 64) {
      const batch = files.slice(i, i + 64);
      const stats = await Promise.all(batch.map((rel) => lstat(path.join(root, rel)).catch(() => undefined)));
      for (const [j, st] of stats.entries()) {
        const rel = batch[j];
        const size = st?.size ?? 0;
        if (named.has(rel)) {
          room = { files: room.files - 1, bytes: room.bytes - size };
          continue;
        }
        folder.files.push({ rel, size });
        folder.count++;
        folder.bytes += size;
        folder.oversized ||= size > MAX_FILE_BYTES;
      }
    }
  }
  // Children always follow their parent in the queue.
  for (const folder of queue.reverse()) {
    for (const child of folder.folders) {
      folder.count += child.count;
      folder.bytes += child.bytes;
      folder.oversized ||= child.oversized;
    }
  }

  const omitted = new Set<string>();
  const dropped: { label: string; count: number; bytes: number }[] = [];
  const weight = (count: number, bytes: number) => Math.max(count / limits.files, bytes / limits.bytes);
  /** Returns false if nothing in the folder was kept. */
  const fill = (folder: Folder): boolean => {
    let kept = false;
    const out: typeof dropped = [];
    const mark = dropped.length;
    let count = 0;
    let bytes = 0;
    for (const f of folder.files.sort((a, b) => a.size - b.size)) {
      if (f.size <= MAX_FILE_BYTES && room.files >= 1 && room.bytes >= f.size) {
        room.files--;
        room.bytes -= f.size;
        kept = true;
        continue;
      }
      omitted.add(f.rel);
      if (f.size > MAX_FILE_BYTES) out.push({ label: f.rel, count: 1, bytes: f.size });
      else count++, (bytes += f.size);
    }
    if (count) out.push({ label: (folder.rel || ".") + "/ 下的 " + count + " 个文件", count, bytes });
    for (const child of folder.folders.sort((a, b) => weight(a.count, a.bytes) - weight(b.count, b.bytes))) {
      const whole = child.count <= room.files && child.bytes <= room.bytes;
      if (whole && !child.oversized) {
        room.files -= child.count;
        room.bytes -= child.bytes;
        kept = true;
        continue;
      }
      // Do not scatter the last bit of room over a huge folder.
      const worth = room.files > limits.files / 20 && room.bytes > limits.bytes / 20;
      if ((whole || worth || branches.has(child.rel)) && fill(child)) kept = true;
      else {
        omitted.add(child.rel);
        out.push({ label: child.rel + "/", count: child.count, bytes: child.bytes });
      }
    }
    kept ||= branches.has(folder.rel);
    // A folder without any kept file is listed once by its parent.
    if (kept || !folder.rel) dropped.push(...out);
    else dropped.length = mark;
    return kept;
  };
  fill(top);
  dropped.sort((a, b) => weight(b.count, b.bytes) - weight(a.count, a.bytes));
  const listed = dropped.slice(0, 8).map((d) => d.label).join("、");
  return { omitted, summary: listed + (dropped.length > 8 ? " 等 " + dropped.length + " 处" : "") };
}
