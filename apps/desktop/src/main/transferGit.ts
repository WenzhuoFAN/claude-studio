// Copy working files byte-for-byte outside Git. Git only transports objects,
// never remotes, repository config, hook programs, or a live worktree/index.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, constants, lstat, mkdir, mkdtemp, readdir, readlink, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { portable } from "./transferArchive.ts";

type GitStatus = { branch: string; commit: string; changes: string[] };
export type GitSnapshot = GitStatus & { bytes: number; format: "sha1" | "sha256" };
/** link: a symbolic link, with a target relative to its own folder. */
export type CodeFile = { path: string; size: number; mode: number; link?: string };
export type CodeScan = {
  files: CodeFile[];
  candidates: Map<string, CodeFile[]>;
  optional: { path: string; size: number; secret: boolean }[];
  excluded: string[];
  warnings: string[];
  git?: GitSnapshot;
  /** Repositories in subfolders, each with a history of its own. */
  repos: { path: string; git: GitSnapshot }[];
};

const badGit = () => new Error("交接包中的 Git 信息不完整或不安全。");
const hex = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// Git for Windows can reject Node's Win32 device path for the null device.
// An absent absolute path disables both global config and hooks on every OS.
const disabled = path.join(os.tmpdir(), "studio-disabled-" + randomUUID()).split(path.sep).join("/");
const gitArgs = ["--no-optional-locks", "--no-replace-objects", "-c", "core.hooksPath=" + disabled,
  "-c", "core.fsmonitor=false", "-c", "protocol.allow=never", "-c", "gc.auto=0", "-c", "transfer.fsckObjects=true",
  "-c", "core.protectHFS=true", "-c", "core.protectNTFS=true", "-c", "log.showSignature=false"];

function command(dir: string, signal?: AbortSignal, options: { objects?: string; localSettings?: boolean } = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(GIT_|MAO_)/i.test(key)) delete env[key];
  Object.assign(env, {
    GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0",
    GIT_COMMITTER_NAME: "Starweave Studio", GIT_COMMITTER_EMAIL: "studio@localhost"
  });
  if (!options.localSettings) Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: disabled });
  if (options.objects) env.GIT_ALTERNATE_OBJECT_DIRECTORIES =
    options.objects.includes(path.delimiter) || options.objects.startsWith('"') ? JSON.stringify(options.objects) : options.objects;
  return (args: string[], stdin?: string, allowMissing = false) => new Promise<string>((resolve, reject) => {
    signal?.throwIfAborted();
    // Do not launch Git in the imported directory (it could contain git.exe).
    const child = execFile("git", [...gitArgs, "-C", dir, ...args],
      { env, signal, windowsHide: true, maxBuffer: 128 * 1024 * 1024, encoding: "buffer" },
      (error, out) => {
        if (signal?.aborted) return reject(signal.reason);
        if (allowMissing && error?.code === 1) return resolve("");
        if (error) return reject(new Error(error.code === "ENOENT" ? "找不到 Git，请先安装 Git。" :
          "Git " + args[0] + " 未完成，请检查仓库、交接包和磁盘空间。"));
        try { resolve(new TextDecoder("utf-8", { fatal: true }).decode(out).replace(/\r?\n$/, "")); }
        catch { reject(new Error("Git 文件名或引用无法用 UTF-8 表示，请先重命名。")); }
      });
    child.stdin?.on("error", () => { /* a failed Git process reports through the callback */ });
    child.stdin?.end(stdin);
  });
}

async function exists(file: string) {
  try { return await lstat(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

// Respect the source computer's global ignore list and newline settings. Even
// a read-only status may invoke a configured clean/process driver. Disable it.
async function dirtyFiles(folder: string, signal?: AbortSignal, ignored = false) {
  const git = command(folder, signal, { localSettings: true });
  const keys = await git(["config", "--name-only", "-z", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"], undefined, true);
  const overrides = keys.split("\0").filter(Boolean).flatMap(key => ["-c", key + (key.endsWith(".required") ? "=false" : "=")]);
  return git([...overrides, "status", "--porcelain=v1", "--untracked-files=all", "--no-renames",
    "--ignore-submodules=all", "-z", ...(ignored ? ["--ignored=matching"] : [])]);
}

async function status(folder: string, signal?: AbortSignal, ignored?: Set<string>): Promise<GitStatus> {
  const git = command(folder, signal);
  const branch = await git(["symbolic-ref", "--quiet", "HEAD"], undefined, true);
  const commit = await git(["rev-parse", "--verify", "--quiet", "HEAD"], undefined, true);
  if ((branch && !branch.startsWith("refs/heads/")) || (!branch && !commit)) throw badGit();
  const lines = await dirtyFiles(folder, signal, !!ignored);
  const changes: string[] = [];
  for (const line of lines.split("\0")) {
    if (line.startsWith("!! ")) ignored?.add(line.slice(3).normalize("NFC"));
    else if (line) changes.push(line);
  }
  return { branch: branch.slice("refs/heads/".length), commit, changes };
}

export async function readGitStatus(folder: string, signal?: AbortSignal): Promise<GitStatus | undefined> {
  if (await exists(path.join(folder, ".git"))) return status(folder, signal);
}

export async function checkWorktrees(folder: string, workdirs: string[], signal?: AbortSignal): Promise<void> {
  const root = await realpath(folder);
  const requested = new Set<string>();
  for (const workdir of new Set(workdirs)) {
    // The coordinator already omits clean, deregistered worktrees.
    if (!await exists(workdir)) throw new Error("无法核对统筹工作树，请先检查目录 " + workdir);
    const dir = await realpath(workdir);
    if (dir !== root) requested.add(dir);
  }
  if (await exists(path.join(root, ".git"))) {
    const git = command(root, signal);
    const records = await git(["worktree", "list", "--porcelain", "-z"]);
    for (const item of records.split("\0\0").filter(Boolean)) {
      const [location, ...fields] = item.split("\0");
      const tree = location.slice("worktree ".length);
      const dir = await realpath(tree).catch(() => "");
      if (dir === root || (!requested.has(dir) && !fields.some(f => f.startsWith("branch refs/heads/studio/modules/")))) continue;
      if (!dir) throw new Error("无法核对统筹工作树，请先检查目录 " + tree);
      requested.delete(dir);
      const work = (await dirtyFiles(dir, signal, true)).split("\0").find(line =>
        line && !(line.startsWith("!! ") && line.slice(3).split("/").some(part => generated.test(part))));
      if (work) throw new Error("统筹工作树 " + dir + " 有未提交的改动，请先处理 " + work.slice(3));
      const tip = fields.find(f => f.startsWith("HEAD "))?.slice(5);
      if (!tip || !hex.test(tip) || await git(["rev-list", "--max-count=1", "HEAD.." + tip]))
        throw new Error("统筹工作树 " + dir + " 有未合并的提交，请先合并到当前分支。");
    }
  }
  if (requested.size) throw new Error("统筹工作树不属于这个项目，请先检查目录 " + [...requested][0]);
}

/** Coordination worktrees name the repository they belong to by its path. */
export async function repairWorktrees(folder: string, workdirs: string[], signal?: AbortSignal): Promise<void> {
  if (!workdirs.length) return;
  const wrong = () => new Error("这个项目的统筹还有独立工作树，新文件夹里要有同一个 Git 仓库。");
  if (!await exists(path.join(folder, ".git"))) throw wrong();
  const git = command(folder, signal);
  const real = (dir: string) => realpath(dir).catch(() => path.resolve(dir));
  const listed = (await git(["worktree", "list", "--porcelain", "-z"])).split("\0").filter(f => f.startsWith("worktree ")).map(f => real(f.slice(9)));
  const known = new Set(await Promise.all(listed));
  for (const dir of workdirs) if (!known.has(await real(dir))) throw wrong();
  await git(["worktree", "repair", ...workdirs]);
}

function refName(name: string) {
  if (!name || name.startsWith("-") || /[\x00-\x20\x7f~^:?*\[\\<>|"]|\.\.|@\{/.test(name) ||
      name.split("/").some(part => !part || part.startsWith(".") || /(?:\.lock|\.)$/i.test(part) ||
        /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)))
    throw new Error("Git 引用无法安全迁移到另一台电脑，请检查 " + name.slice(0, 256));
  return name;
}

export function validateGit(value: unknown): GitSnapshot {
  if (!value || typeof value !== "object") throw badGit();
  const { branch, commit, changes, bytes, format } = value as GitSnapshot;
  if ((format !== "sha1" && format !== "sha256") || !Number.isSafeInteger(bytes) || bytes < 0 ||
      typeof branch !== "string" || typeof commit !== "string" || (!branch && !commit) ||
      (commit && (!hex.test(commit) || commit.length !== (format === "sha1" ? 40 : 64))) ||
      !Array.isArray(changes) || changes.some(s => typeof s !== "string" || s.includes("\0"))) throw badGit();
  if (branch) refName(branch);
  return { branch, commit, changes, bytes, format };
}

const generated = /^(?:node_modules|\.venv|__pycache__|\.cache|\.next|\.gradle|\.pytest_cache|\.turbo|DerivedData|\.build(?:[~._-].*|\d+)?)$/i;
// Xcode can put these caches under a custom -derivedDataPath. Keep build/,
// exported products and any tracked tree in the normal selection.
const xcodeCache = /^(?:\.DerivedData|(?:Intermediates|ModuleCache|CompilationCache|SDKStatCaches|Index)\.noindex|SDKExplicitPrecompiledModules)$/i;
const sensitive = /(?:^|\/)(?:\.env(?:rc|\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.ssh|\.aws|\.gnupg|id_(?:rsa|ed25519|ecdsa|dsa)|[^/]*\.(?:pem|key|p8|pfx|p12)|(?:secrets?|credentials?|tokens?|auth)\.(?:json|ya?ml|toml|ini))(?:$|\/)/i;
const cliPrivate = /(?:^|\/)(?:\.claude\.json|\.claude\/(?:projects|sessions|history\.jsonl|\.credentials\.json|debug)|\.codex\/(?:sessions|archived_sessions|auth\.json|log|history\.jsonl|[^/]+\.sqlite.*)|\.gemini\/(?:tmp|oauth_creds\.json|google_accounts\.json))(?:$|\/)/i;
const inside = (parent: string, child: string) => {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
};
const slashes = (name: string) => name.split(path.sep).join("/");

/** Where a link leads, as long as that is inside the project. The new computer
 * has another project path, so an absolute target becomes a relative one. */
async function linkTarget(root: string, name: string): Promise<string | undefined> {
  const full = path.join(root, name), dir = path.dirname(full);
  const raw = await readlink(full);
  const plain = !path.isAbsolute(raw) && path.normalize(raw) === raw;
  const target = plain ? path.join(dir, raw) : await realpath(full).catch(() => "");
  if (!target || !inside(root, target)) return;
  try { portable(slashes(path.relative(root, target))); }
  catch { return; }
  return slashes(path.relative(dir, target));
}

/** The importer creates links last. Until then every folder is a real one, so
 * the text of a normalized target decides whether it stays in the project. */
export function validateLink(link: { path: string; target: string }) {
  const { path: name, target } = link;
  const base = path.posix.dirname(portable(name));
  if (typeof target !== "string" || !target || target.startsWith("/") || target.includes("\\") || path.posix.normalize(target) !== target || target.endsWith("/"))
    throw new Error("交接包中的链接不安全：" + name);
  portable(path.posix.join(base, target));
  return { path: name, target };
}

type Inventory = { ignored: Set<string>; modes: Map<string, number>; git?: GitSnapshot; filesOnly?: string };

async function inventory(folder: string, signal?: AbortSignal): Promise<Inventory> {
  const marker = await exists(path.join(folder, ".git"));
  const ignored = new Set<string>(), modes = new Map<string, number>();
  if (!marker) {
    if (await exists(path.join(folder, "HEAD")) && await exists(path.join(folder, "objects")) && await exists(path.join(folder, "refs")))
      throw new Error("这是 Git 数据目录，请从工作区根目录转移。");
    for (let dir = path.dirname(folder); path.dirname(dir) !== dir; dir = path.dirname(dir)) {
      if (await exists(path.join(dir, ".git"))) return { ignored, modes, filesOnly: "它属于上级目录的仓库 " + dir };
    }
    return { ignored, modes };
  }
  const git = command(folder, signal);
  if (await realpath(await git(["rev-parse", "--show-toplevel"])) !== folder) throw new Error("请从 Git 工作区根目录转移。");
  const state = await status(folder, signal, ignored);
  const index = await git(["ls-files", "-t", "--stage", "-z"]);
  for (const entry of index.split("\0").filter(Boolean)) {
    const at = entry.indexOf("\t"), name = entry.slice(at + 1);
    const [flag, mode, , stage] = entry.slice(0, at).split(" ");
    if (cliPrivate.test(name)) throw new Error("Git 已跟踪本机凭据或会话，请先移除并核对历史 " + name);
    if (flag === "S" || stage !== "0") throw new Error("请先补全稀疏检出或解决 Git 冲突 " + name);
    modes.set(name.normalize("NFC"), mode === "100755" ? 0o755 : 0o644);
  }
  if (await git(["rev-parse", "--is-shallow-repository"]) !== "false") return { ignored, modes, filesOnly: "这是浅克隆，历史不完整" };
  const sizes = await git(["count-objects", "-v"]);
  const bytes = [...sizes.matchAll(/^size(?:-pack)?: (\d+)$/gm)].reduce((n, m) => n + Number(m[1]) * 1024, 0);
  const format = await git(["rev-parse", "--show-object-format"]);
  return { git: validateGit({ ...state, bytes, format }), ignored, modes };
}

const denied = (error: unknown) => ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");

/** Everything in the folder that can move. What cannot is named in a warning,
 * so that one odd file never keeps the rest of a project on the old computer. */
export async function scanCode(folder: string, signal?: AbortSignal): Promise<CodeScan> {
  folder = await realpath(folder);
  const files: CodeFile[] = [], optional = new Map<string, CodeScan["optional"][number]>();
  const candidates = new Map<string, CodeFile[]>(), repos: CodeScan["repos"] = [];
  const warnings = new Set<string>(), excluded = new Set<string>();
  const left = new Map<string, string[]>();
  const leave = (reason: string, name: string) => {
    if (!left.has(reason)) left.set(reason, []);
    left.get(reason)!.push(name);
  };
  let root: GitSnapshot | undefined;

  async function repository(base: string) {
    let repo: Inventory;
    try { repo = await inventory(path.resolve(folder, base), signal); }
    catch (error) {
      signal?.throwIfAborted();
      // The project itself must be put in order first. A repository somewhere inside it is not worth stopping for.
      if (!base) throw error;
      repo = { ignored: new Set(), modes: new Map(), filesOnly: (error as Error).message };
    }
    const { git, ignored, modes, filesOnly } = repo;
    if (filesOnly) warnings.add((base ? "「" + base.slice(0, -1) + "」" : "这个项目") + "的 Git 历史带不走，只带现有文件。原因：" + filesOnly);
    if (git) {
      if (base) repos.push({ path: base.slice(0, -1), git });
      else root = git;
      excluded.add(".git 配置、远程地址和钩子");
      if ([...modes.keys()].some(name => sensitive.test(name)))
        warnings.add("Git 已跟踪疑似密钥文件。未勾选的文件在新电脑上会显示为已删除，暂存区和历史里的内容仍会带走。");
    }
    const own = (name: string) => name.slice(base.length).normalize("NFC");
    const tracked = (dir: string) => { for (const name of modes.keys()) if (name.startsWith(dir)) return true; return false; };

    async function visit(prefix: string, group?: string) {
      signal?.throwIfAborted();
      let entries;
      try { entries = await readdir(path.join(folder, prefix), { withFileTypes: true }); }
      catch (error) {
        if (!prefix || !denied(error)) throw error;
        return leave("没有读取权限", prefix);
      }
      for (const entry of entries) {
        signal?.throwIfAborted();
        const name = prefix + entry.name;
        if (cliPrivate.test(name)) {
          excluded.add(name);
          continue;
        }
        if (/^\.git$/i.test(entry.name)) {
          if (prefix !== base) excluded.add(name);
          continue;
        }
        // Finder rewrites these while a folder is open.
        if (entry.name === ".DS_Store" && !modes.has(own(name))) continue;
        const full = path.join(folder, name);
        const stat = await lstat(full);
        const directory = stat.isDirectory();
        const relative = name + (directory ? "/" : "");
        const skip = directory && (generated.test(entry.name) || xcodeCache.test(entry.name)) && !tracked(own(relative));
        if (skip && !group && !ignored.has(own(relative))) excluded.add(relative);
        const secret = sensitive.test(name);
        const key = secret && (!group || !sensitive.test(group)) ? relative :
          group ?? (ignored.has(own(relative)) || skip ? relative : undefined);
        try { portable(name); }
        catch {
          leave("名称在其他电脑上不能用，想带走请先改名", relative);
          continue;
        }
        if (directory) {
          if (!key && await exists(path.join(full, ".git")).catch(() => undefined)) await repository(relative);
          else await visit(relative, key);
          continue;
        }
        const file: CodeFile = { path: name, size: 0, mode: 0o644 };
        if (stat.isSymbolicLink()) {
          file.link = await linkTarget(folder, name);
          if (!file.link) {
            leave("链接指向项目外面", name);
            continue;
          }
        } else if (!stat.isFile()) {
          leave("不是普通文件", name);
          continue;
        } else if (await access(full, constants.R_OK).then(() => false, denied)) {
          leave("没有读取权限", name);
          continue;
        } else {
          file.size = stat.size;
          file.mode = process.platform === "win32" ? modes.get(own(name)) ?? 0o644 : stat.mode & 0o111 ? 0o755 : 0o644;
        }
        if (key) {
          const option = optional.get(key) ?? { path: key, size: 0, secret };
          option.size += file.size;
          optional.set(key, option);
          if (!candidates.has(key)) candidates.set(key, []);
          candidates.get(key)!.push(file);
        } else files.push(file);
      }
    }
    await visit(base);
  }
  await repository("");
  for (const [reason, names] of left)
    warnings.add(names.length + " 项不会带走（" + reason + "）：" + names.slice(0, 5).join("、") + (names.length > 5 ? " 等" : ""));
  return { files, candidates, optional: [...optional.values()], excluded: [...excluded], warnings: [...warnings], git: root, repos };
}

export async function selectCode(folder: string, scan: CodeScan, selected: string[], signal?: AbortSignal): Promise<CodeFile[]> {
  const files = [...scan.files];
  for (const name of new Set(selected)) {
    const selectedFiles = scan.candidates.get(name);
    if (!selectedFiles) throw new Error("选择的文件不在转移清单内，请重新扫描。");
    for (const file of selectedFiles) {
      signal?.throwIfAborted();
      const stat = await lstat(path.join(folder, file.path));
      if (file.link ? !stat.isSymbolicLink() : !stat.isFile()) throw new Error("文件已改变，请重新打开转移清单 " + file.path);
      files.push(file);
    }
  }
  return files;
}

const initArgs = (git: GitSnapshot) => ["init", "--template=", "--object-format=" + git.format];

export async function writeBundle(folder: string, bundlePath: string, snapshot: GitSnapshot, signal?: AbortSignal): Promise<void> {
  const source = command(folder, signal);
  const current = await status(folder, signal);
  if (current.branch !== snapshot.branch || current.commit !== snapshot.commit ||
      JSON.stringify(current.changes) !== JSON.stringify(snapshot.changes))
    throw new Error("Git 状态已变化，请重新打开转移清单。");
  const objects = await source(["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  const temp = await mkdtemp(path.join(os.tmpdir(), "starweave-bundle-"));
  try {
    await command(temp, signal)(initArgs(snapshot));
    const git = command(temp, signal, { objects });
    // Feed the stage entries to our own index. Running write-tree on the live
    // repository could otherwise update its index cache and write new objects.
    const entries = await source(["ls-files", "--stage", "-z"]);
    await git(["update-index", "-z", "--index-info"], entries);
    const tree = await git(["write-tree"]);
    const refs = (await source(["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags"])).split(/\r?\n/).filter(Boolean);
    const seen = new Set<string>();
    for (const ref of refs) {
      const name = refName(ref.split(" ")[0]), key = name.normalize("NFC").toUpperCase();
      if (seen.has(key)) throw new Error("Git 引用重名或仅大小写不同，请先重命名 " + name);
      seen.add(key);
    }
    const stashes = (await source(["stash", "list", "--format=%H"])).split(/\r?\n/).filter(Boolean).reverse();
    refs.push("refs/studio/index " + tree);
    if (snapshot.commit) refs.push("refs/studio/head " + snapshot.commit);
    stashes.forEach((hash, index) => refs.push("refs/studio/stash/" + index + " " + hash));
    await git(["update-ref", "--stdin"], refs.map(ref => "create " + ref + "\n").join(""));
    await git(["bundle", "create", path.resolve(bundlePath), "--branches", "--tags", "--glob=refs/studio/*"]);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function restoreGit(folder: string, bundlePath: string, snapshot: GitSnapshot, signal?: AbortSignal): Promise<void> {
  const metadata = path.resolve(folder, ".git");
  const { branch, commit } = validateGit(snapshot);
  if (await exists(metadata)) throw new Error("目标文件夹中已存在 Git 仓库。");
  await mkdir(metadata);
  let temp: string | undefined;
  try {
    // Even Git's subprocesses run in an empty directory. A package containing
    // git.exe, a DLL or a .gitattributes file cannot affect this worktree.
    temp = await mkdtemp(path.join(os.tmpdir(), "starweave-restore-"));
    const git = command(temp, signal);
    await git([...initArgs(snapshot), "--separate-git-dir=" + metadata]);
    const output = await git(["bundle", "unbundle", path.resolve(bundlePath)]);
    const names = new Set<string>(), refs = new Map<string, string>(), stashes = new Map<number, string>();
    let head = "", index = "";
    for (const line of output.split(/\r?\n/)) {
      const [hash, name, ...rest] = line.split(" ");
      if (!hex.test(hash) || !name || rest.length) throw badGit();
      const key = name.normalize("NFC").toUpperCase();
      if (names.has(key)) throw badGit();
      names.add(key);
      if (name === "refs/studio/index") index = hash;
      else if (name === "refs/studio/head") head = hash;
      else if (/^refs\/studio\/stash\/(0|[1-9][0-9]*)$/.test(name)) stashes.set(Number(name.split("/").pop()), hash);
      else if (/^refs\/(?:heads|tags)\//.test(name)) refs.set(refName(name), hash);
      else throw badGit();
    }
    if (!index || head !== commit || (branch && (refs.get("refs/heads/" + branch) ?? "") !== commit)) throw badGit();
    await git(["update-ref", "--stdin"], [...refs].map(([name, hash]) => "create " + name + " " + hash + "\n").join(""));
    if (branch) await git(["symbolic-ref", "HEAD", "refs/heads/" + branch]);
    else await git(["update-ref", "--no-deref", "HEAD", commit]);
    for (let i = 0; i < stashes.size; i++) {
      const hash = stashes.get(i);
      if (!hash) throw badGit();
      const subject = await git(["log", "-1", "--format=%s", hash]);
      await git(["stash", "store", "-m", subject, hash]);
    }
    // No checkout, reset --hard or clean/smudge filters. Never rewrite files
    // already unpacked by the outer transaction (including their line endings).
    await git(["read-tree", index]);
    await git(["fsck", "--no-dangling"]);
  } catch (error) {
    await rm(metadata, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
