import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { skipEntry } from "./snapshot.js";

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
  return { focus, includes, narrower };
}
