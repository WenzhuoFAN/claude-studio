import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, lstatSync, mkdirSync, promises as fs, readdirSync, renameSync, rmSync, rmdirSync } from "node:fs";
import path from "node:path";
import type { Board, FolderChoice, Project, RunMeta, TransferImport, TransferPreview, TransferProgress } from "../shared/types";
import type { DevicePreview, HandoffSummary, Machine } from "../shared/handoff";
import { checkTargetPaths, estimateRestore, forTarget } from "./devicePackage.ts";
import type { ProjectStore } from "./projects";
import type { RunManager } from "./runs";
import { scanHistory } from "./history.ts";
import { pathRegistry, portable, readArchive, writeArchive, type ArchiveSource, type CheckedArchive } from "./transferArchive.ts";
import {
  checkWorktrees,
  readGitStatus,
  repairWorktrees,
  restoreGit,
  scanCode,
  selectCode,
  validateGit,
  validateLink,
  writeBundle,
  type CodeScan,
  type GitSnapshot,
} from "./transferGit.ts";
import { TransferDigest } from "./transferBrief.ts";
import { attachmentAlias, checkedId, copyHistory, portableBoard, portableMeta } from "./transferRecords.ts";

export type TransferContext = {
  target?: { source: Machine; receiver: Machine };
  root: string;
  version: string;
  projects: ProjectStore;
  runs: RunManager;
  groups: () => TransferImport["groups"];
  boardPath: (id: string) => string;
  workdirs?: (id: string) => string[];
  progress?: (progress: TransferProgress) => void;
  importedBoard?: (id: string, board: Board) => void;
};
type State = Pick<GitSnapshot, "branch" | "commit" | "changes">;
type PackageData = {
  name: string;
  folder: string;
  createdAt: number;
  withCode: boolean;
  board: Board;
  runs: ReturnType<typeof portableMeta>[];
  git?: GitSnapshot;
  status?: State;
  /** both since format 2 */
  repos?: { path: string; git: GitSnapshot }[];
  links?: { path: string; target: string }[];
};
const rm = (dir: string) => fs.rm(dir, { force: true, recursive: true, maxRetries: 3 });
async function cleanup(dir: string, committed: boolean) {
  try {
    await rm(dir);
  } catch (e) {
    if (!committed) throw e;
    // A locked empty staging folder must not cause a second import.
    console.warn("[transfer] 临时目录暂时无法清理", e);
  }
}
const size = (list: { size: number }[]) => list.reduce((sum, f) => sum + f.size, 0);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const stat = (name: string) =>
  fs.lstat(name).catch((e) => {
    if (!missing(e)) throw e;
  });
const inside = (parent: string, child: string) => {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
};

// Folders that the app, its updater and Chromium keep in userData. Projects
// may live next to them: people do create project folders there.
const PRIVATE = new Set(
  (
    "data|runs|attachments|logins|tools|update|logs|cache|code cache|crashpad|dawngraphitecache|dawnwebgpucache|" +
    "dictionaries|extension state|extensions|file system|gpucache|gpupersistentcache|grshadercache|shadercache|indexeddb|" +
    "local extension settings|local storage|network|partitions|service worker|session storage|shared dictionary|" +
    "sharedstorage|videodecodestats|webstorage|blob_storage|databases"
  ).split("|")
);

// Resolve ancestors first, including a symlink to an account folder.
export async function protectProfile(root: string, folder: string, advice: string) {
  const profile = await fs.realpath(root);
  const dir = (await stat(folder))
    ? await fs.realpath(folder)
    : path.join(await fs.realpath(path.dirname(folder)), path.basename(folder));
  const top = path.relative(profile, dir).split(path.sep)[0].toLowerCase();
  if (inside(dir, profile) || (inside(profile, dir) && (PRIVATE.has(top) || top.startsWith("."))))
    throw new Error("这个文件夹里有工作室自己的数据（登录信息、对话记录等），" + advice + "：" + dir);
}

function summary(status?: State): State | undefined {
  if (!status) return;
  const { branch, commit, changes } = status;
  if (
    typeof branch !== "string" ||
    typeof commit !== "string" ||
    !Array.isArray(changes) ||
    changes.some((c) => typeof c !== "string")
  )
    throw new Error("交接包中的 Git 状态损坏");
  const list = changes.slice(0, 40).map((c) => c.slice(0, 300));
  if (changes.length > 40) list.push("另有 " + (changes.length - 40) + " 项，请核对本机状态");
  return { branch: branch.slice(0, 300), commit: commit.slice(0, 64), changes: list };
}

function checkContents({ data, files }: CheckedArchive) {
  const m = data as PackageData;
  const invalid = () => new Error("交接包项目清单损坏或不完整");
  if (
    typeof m?.name !== "string" ||
    !m.name.trim() ||
    typeof m.folder !== "string" ||
    m.folder.length > 32768 ||
    !(path.win32.isAbsolute(m.folder) || path.posix.isAbsolute(m.folder)) ||
    typeof m.withCode !== "boolean" ||
    !Number.isFinite(m.createdAt) ||
    !Array.isArray(m.runs) ||
    [m.repos, m.links].some((list) => list !== undefined && (!m.withCode || !Array.isArray(list)))
  )
    throw invalid();
  const runs = m.runs.map((r) => portableMeta(r as RunMeta));
  const ids = new Map(runs.map((r) => [r.id, r.id]));
  const histories = new Set(ids.keys());
  const attachments = new Map(runs.map((r) => [r.id, new Map<string, number>()]));
  const git = m.git ? validateGit(m.git) : undefined;
  if (ids.size !== runs.length || (git && !m.withCode)) throw invalid();
  const repos = (m.repos ?? []).map((r) => ({ path: portable(r?.path), git: validateGit(r.git) }));
  const links = (m.links ?? []).map((l) => validateLink(l ?? {}));
  // Nothing may be stored below a link, or it would be written to where the link leads.
  const register = pathRegistry();
  for (const f of files) if (f.path.startsWith("code/")) register(f.path.slice(5));
  for (const l of links) register(l.path);
  const bundles = new Set(repos.map((_, i) => "repos/" + i + ".bundle"));
  if (new Set(repos.map((r) => r.path.normalize("NFC").toUpperCase())).size !== repos.length) throw invalid();
  let bundle = false;
  for (const f of files) {
    const [kind, id, name, ...rest] = f.path.split("/");
    if (m.withCode && kind === "code" && id) continue;
    if (f.path === "repo.bundle" && git) {
      bundle = true;
      continue;
    }
    if (bundles.delete(f.path)) continue;
    if (!ids.has(id) || rest.length) throw invalid();
    if (kind === "runs" && name === "events.jsonl" && histories.delete(id)) continue;
    if (kind === "attachments" && name) {
      attachments.get(id)!.set(name, f.size);
      continue;
    }
    throw invalid();
  }
  if (histories.size || bundles.size || bundle !== !!git) throw invalid();
  return {
    name: m.name,
    createdAt: m.createdAt,
    folder: m.folder,
    withCode: m.withCode,
    runs,
    git,
    repos,
    links,
    status: summary(git ?? m.status),
    board: portableBoard(m.board, runs, ids),
    attachments,
  };
}

export async function checkSpace(dirs: [string, number][]) {
  const disks = new Map<number, { available: number; required: number }>();
  for (const [dir, required] of dirs) {
    const { dev } = await fs.stat(dir);
    const { bavail, bsize } = await fs.statfs(dir);
    const disk = disks.get(dev) ?? { available: bavail * bsize, required: 16 * 1024 ** 2 };
    disk.required += required;
    disks.set(dev, disk);
    if (disk.available < disk.required) throw new Error("磁盘剩余空间不足，请清理后重试：" + dir);
  }
}

function usable(name: string) {
  try {
    return portable(name);
  } catch {
    return "";
  }
}

const emptyError = () => new Error("请选择新文件夹或空文件夹，不会覆盖已有文件");
/** Finder leaves its view settings in every folder it has shown. */
const contents = (names: string[]) => names.filter((name) => name !== ".DS_Store");

/** Move a prepared folder to its place, never over existing files. Returns how to undo it. */
function place(from: string, to: string) {
  const previous = lstatSync(to, { throwIfNoEntry: false });
  if (previous) {
    if (!previous.isDirectory() || contents(readdirSync(to)).length) throw emptyError();
    rmSync(path.join(to, ".DS_Store"), { force: true });
    // Windows cannot rename a directory over an empty directory.
    if (process.platform === "win32") rmdirSync(to);
  }
  renameSync(from, to);
  return () => {
    renameSync(to, from);
    if (previous && !existsSync(to)) mkdirSync(to, { mode: previous.mode });
  };
}

function pathLength(name: string) {
  if (process.platform === "win32" ? name.length >= 260 : Buffer.byteLength(name) >= 1024)
    throw new Error("路径过长，请缩短文件名或选择更短的目标路径：" + name);
}

// All files are prepared on their destination volumes. The final, synchronous
// section makes no copy, never replaces a non-empty directory, and undoes its
// own renames if the atomic project list write fails.
function publish(ctx: TransferContext, p: Project, metas: RunMeta[], moves: [string, string][], code?: string) {
  const undo: (() => void)[] = [];
  try {
    if (metas.some((m) => ctx.runs.meta(m.id))) throw new Error("对话编号冲突，请重试");
    if (code) undo.push(place(code, p.folder));
    for (const [from, to] of moves) {
      if (lstatSync(to, { throwIfNoEntry: false })) throw new Error("目标已存在，请重试");
      renameSync(from, to);
      undo.push(() => renameSync(to, from));
    }
    ctx.projects.commitTransfer(p);
  } catch (error) {
    for (const back of undo.reverse()) back();
    throw error;
  }
}

export class ProjectTransfer {
  private ctx: TransferContext;
  private active?: AbortController;
  private summary?: HandoffSummary;
  deviceSummary(): HandoffSummary {
    if (!this.summary) throw new Error("请先校验交接包");
    return this.summary;
  }
  private previewed?: { id: string; stamp: string; codeStamp: string };
  private finished?: Promise<void>;
  private incoming?: { file: string; checked: CheckedArchive; data: ReturnType<typeof checkContents> };
  constructor(ctx: TransferContext) {
    this.ctx = ctx;
  }

  get busy() {
    return !!this.active;
  }
  cancel() {
    this.active?.abort(new Error("已取消交接"));
    this.incoming = this.previewed = undefined;
    return this.finished;
  }
  private async job<T>(execute: (signal: AbortSignal) => Promise<T>, id?: string) {
    if (this.active) throw new Error("交接正在进行，请稍后重试");
    const unlock = id ? this.ctx.runs.lockTransfer(id) : undefined;
    const controller = (this.active = new AbortController());
    let done!: () => void;
    this.finished = new Promise<void>((resolve) => {
      done = resolve;
    });
    try {
      return await execute(controller.signal);
    } catch (e: any) {
      controller.signal.throwIfAborted();
      if (e.code === "ENOSPC") throw new Error("磁盘剩余空间不足，请清理后重试");
      if (e.code === "ENAMETOOLONG") throw new Error("文件路径过长，请选择更短的路径");
      if (e.code === "EEXIST" || e.code === "ENOTEMPTY") throw new Error("文件已存在，请换一个名称或空文件夹");
      if (e.code === "ENOENT") throw new Error("找不到文件，请核对路径并重新选择：" + e.path);
      if (e.code === "EACCES" || e.code === "EPERM") throw new Error("没有文件读写权限，请核对目录：" + e.path);
      throw e;
    } finally {
      this.active = undefined;
      unlock?.();
      done();
    }
  }
  private report(label: string) {
    this.ctx.progress?.({ label });
    let last = -1;
    return (done: number, total: number) => {
      const percent = Math.min(100, Math.floor((done * 100) / Math.max(1, total)));
      if (percent !== last) {
        last = percent;
        this.ctx.progress?.({ label, percent });
      }
    };
  }

  private async inventory(id: string, signal: AbortSignal, includeCode: boolean) {
    const { projects, runs, root } = this.ctx;
    const p = projects.get(id);
    if (!p || p.removed) throw new Error("项目已移除");
    const metas = runs.transferMetas(id);
    const workdirs = [...(this.ctx.workdirs?.(id) ?? [])];
    const elsewhere: string[] = [];
    for (const m of metas) {
      if (path.resolve(m.workdir) === path.resolve(p.folder)) continue;
      if (!m.isolatedModule) elsewhere.push("「" + m.title + "」在另一个文件夹里工作，那里的文件不会带走：" + m.workdir);
      else if (existsSync(m.workdir)) workdirs.push(m.workdir);
    }
    const attachments: ArchiveSource[] = [];
    const histories: ArchiveSource[] = [];
    for (const m of metas) {
      signal.throwIfAborted();
      const run = checkedId(m.id);
      const events = path.join(root, "runs", run, "events.jsonl");
      const info = await stat(events);
      if (!info?.isFile() || !(await fs.lstat(path.dirname(events))).isDirectory())
        throw new Error("找不到完整的对话历史，请检查「" + m.title + "」");
      histories.push({ path: "runs/" + run + "/events.jsonl", source: events, size: info.size, mode: 0o644 });
      const dir = path.join(root, "attachments", run);
      const entry = await stat(dir);
      if (!entry) continue;
      if (!entry.isDirectory()) throw new Error("无法安全读取附件目录：" + dir);
      const claimed = new Set<string>();
      for (const name of await fs.readdir(dir)) {
        const source = path.join(dir, name);
        const item = await fs.lstat(source);
        // Members may keep folders of their own here. No message refers to them.
        if (this.ctx.target && !item.isDirectory() && !item.isFile())
          throw new Error("附件无法安全转移，请在原项目中核对：" + name);
        if (!item.isFile()) continue;
        let filename = usable(name);
        if (this.ctx.target && (!filename || claimed.has(name.normalize("NFC").toUpperCase()) ||
            (this.ctx.target.receiver.platform === "win32" && name.length > 80))) filename = attachmentAlias(name);
        if (!filename) continue;
        claimed.add(filename.normalize("NFC").toUpperCase());
        attachments.push({ path: "attachments/" + run + "/" + filename, source, root: dir, size: item.size, mode: 0o644 });
      }
    }
    let scan: CodeScan | undefined, codeError: string | undefined;
    if (includeCode) {
      try {
        if (!(await stat(p.folder))) throw new Error("找不到项目文件夹 " + p.folder + "，请在「控制中心 → 项目文件夹」重新指定。");
        await protectProfile(root, p.folder, "不能连代码一起打包，可以改选「只带对话和附件」");
        await checkWorktrees(p.folder, workdirs, signal);
        const code = await scanCode(p.folder, signal);
        scan = this.ctx.target ? forTarget(code, this.ctx.target.source, this.ctx.target.receiver) : code;
      } catch (e: any) {
        signal.throwIfAborted();
        codeError = e.message;
      }
    }
    const storage = this.ctx.target && estimateRestore([
      ...attachments, ...histories, ...(scan?.files ?? []).map(f => ({ path: "code/" + f.path, size: f.size })),
      ...[scan?.git, ...(scan?.repos ?? []).map(r => r.git)].flatMap(g => g ? [{ path: "repo.bundle", size: g.bytes }] : []),
    ], this.ctx.target.receiver.platform);
    const view: TransferPreview & Partial<DevicePreview> = {
      ...(storage && { historyBytes: size(histories), attachments: attachments.length, localBytes: storage.localBytes,
        workBytes: storage.workBytes, tools: storage.tools }),
      name: p.name,
      runs: metas.length,
      attachmentBytes: size(attachments),
      codeBytes: size(scan?.files ?? []) + (scan?.git?.bytes ?? 0) + (scan?.repos ?? []).reduce((sum, r) => sum + r.git.bytes, 0),
      optional: scan?.optional ?? [],
      warnings: [...elsewhere, ...(scan?.warnings ?? [])],
      excluded: scan?.excluded ?? [],
      codeError,
    };
    const stamp = createHash("sha256")
      .update(JSON.stringify([p.name, p.folder, metas.map((m) => m.id), histories, attachments]))
      .digest("hex");
    const hash = createHash("sha256");
    if (scan) {
      for (const f of scan.files) hash.update(JSON.stringify(f));
      for (const [name, files] of scan.candidates) {
        hash.update(JSON.stringify(name));
        for (const f of files) hash.update(JSON.stringify(f));
      }
      hash.update(JSON.stringify([scan.git, scan.repos]));
    }
    return { view, stamp, codeStamp: hash.digest("hex"), p, metas, attachments, histories, scan };
  }

  preview(id: string) {
    return this.job(async (signal) => {
      this.previewed = undefined;
      this.report("正在统计项目文件");
      const { view, stamp, codeStamp } = await this.inventory(id, signal, true);
      this.previewed = { id, stamp, codeStamp };
      return view;
    }, id);
  }

  export(id: string, withCode: boolean, selected: string[], file: string) {
    return this.job(async (signal) => {
      this.summary = undefined;
      this.report("正在核对项目状态");
      const preview = this.previewed;
      if (preview?.id !== id || !Array.isArray(selected)) throw new Error("请先打开转移清单");
      const { p, metas, attachments, histories, scan, view, stamp, codeStamp } = await this.inventory(id, signal, withCode);
      if (withCode && !scan) throw new Error(view.codeError);
      if (preview.stamp !== stamp || (withCode && preview.codeStamp !== codeStamp))
        throw new Error("清单已改变，请关闭窗口后重新转移");
      const parent = await fs.realpath(path.dirname(file));
      if (existsSync(p.folder) && inside(await fs.realpath(p.folder), parent)) throw new Error("请将交接包保存到项目目录之外");
      if (await stat(file)) throw new Error("交接包已存在，请选择新的文件名");
      const chosen = scan ? await selectCode(p.folder, scan, selected, signal) : [];
      if (this.ctx.target && selected.length) checkTargetPaths(chosen, this.ctx.target.receiver.platform);
      const git = scan?.git;
      const repos = scan?.repos ?? [];
      const links = chosen.flatMap((f) => (f.link ? [{ path: f.path, target: f.link }] : []));
      const history = [git, ...repos.map((r) => r.git)].reduce((sum, g) => sum + (g?.bytes ?? 0), 0);
      await checkSpace([[parent, size(attachments) + size(chosen) + 2 * (size(histories) + history)]]);
      const temp = await fs.mkdtemp(path.join(parent, ".starweave-"));
      let committed = false;
      try {
        const staging = path.join(temp, "data");
        await fs.mkdir(staging);
        const sources: ArchiveSource[] = [...attachments];
        const runs = metas.map(portableMeta);
        const ids = new Map(runs.map((m) => [m.id, m.id]));
        const board = portableBoard(
          (await this.board(id)) as Board,
          runs,
          ids
        );
        let status: State | undefined = git;
        if (!status && existsSync(p.folder)) {
          try {
            status = await readGitStatus(p.folder, signal);
          } catch (error) {
            // The Git summary is optional for a conversation-only handoff.
            signal.throwIfAborted();
            if (withCode) throw error;
          }
        }
        const data: PackageData = {
          name: p.name,
          folder: p.folder,
          createdAt: p.createdAt,
          withCode,
          board,
          runs,
          git,
          status: summary(status),
          ...(repos.length ? { repos } : {}),
          ...(links.length ? { links } : {}),
        };
        const bundles = [...(git ? [{ path: "", git, name: "repo.bundle" }] : []), ...repos.map((r, i) => ({ ...r, name: "repos/" + i + ".bundle" }))];
        if (bundles.length) this.report("正在打包本地分支、标签和储藏");
        for (const [i, r] of bundles.entries()) {
          const source = path.join(staging, "bundle-" + i);
          await writeBundle(path.join(p.folder, r.path), source, r.git, signal);
          sources.push({ source, path: r.name, size: (await fs.stat(source)).size, mode: 0o644 });
        }
        const progress = this.report("正在整理对话");
        for (const [i, h] of histories.entries()) {
          const source = path.join(staging, "events-" + i);
          const prefix = "attachments/" + runs[i].id + "/";
          const attached = attachments.filter(a => a.path.startsWith(prefix));
          const map = new Map(attached.map(a => [a.path.slice(prefix.length), a.size]));
          const aliases = new Map(attached.map(a => [path.basename(a.source).normalize("NFC"), a.path.slice(prefix.length)]));
          await copyHistory(h.source, source, { ids, attachments: map, strict: !!this.ctx.target, aliases }, signal);
          sources.push({ ...h, source, size: (await fs.stat(source)).size });
          progress(i + 1, histories.length);
        }
        for (const f of chosen) if (!f.link) sources.push({ path: "code/" + f.path, size: f.size, mode: f.mode, source: path.join(p.folder, f.path), root: p.folder });
        const tmp = path.join(temp, "project.part");
        const expected = await writeArchive(tmp, this.ctx.version, data, sources, {
          signal,
          progress: this.report("正在打包"),
          format: repos.length || links.length ? 2 : 1,
        });
        await rm(staging);
        const checked = await readArchive(tmp, { signal, expected, progress: this.report("正在校验交接包") });
        checkContents(checked);
        if (this.ctx.target) {
          this.summary = {
            ...estimateRestore(checked.files, this.ctx.target.receiver.platform), runs: runs.length, withCode, links: links.length,
            omitted: scan ? new Set([...scan.excluded, ...scan.optional.map(o => o.path)].filter(p => !selected.includes(p))).size : 0,
          };
        }
        signal.throwIfAborted();
        if (await stat(file)) throw new Error("交接包已存在，请选择新的文件名");
        signal.throwIfAborted();
        renameSync(tmp, file);
        committed = true;
        return file;
      } finally {
        await cleanup(temp, committed);
      }
    }, id);
  }

  open(file: string): Promise<TransferImport> {
    return this.job(async (signal) => {
      this.incoming = undefined;
      const checked = await readArchive(file, { signal, progress: this.report("正在校验交接包") });
      const data = checkContents(checked);
      const groups = this.ctx.groups();
      const missingGroups = data.runs.filter((m) => !groups.some((g) => g.id === m.options.groupId)).length;
      const warnings: string[] = [];
      if (data.git || data.repos.length) warnings.push("需要本机 Git。远程地址、钩子和登录信息不会恢复。");
      if (process.platform === "win32" && data.links.length)
        warnings.push("包里有 " + data.links.length + " 个符号链接，Windows 上不会恢复，例如 " + data.links[0].path + "。");
      if (process.platform === "win32" && checked.files.some((f) => f.mode === 0o755))
        warnings.push("Windows 不使用 Unix 可执行权限，文件内容和换行符原样保留。");
      this.incoming = { file, checked, data };
      this.summary = { ...estimateRestore(checked.files, process.platform as Machine["platform"]),
        runs: data.runs.length, withCode: data.withCode, links: data.links.length, omitted: 0 };
      return {
        name: data.name,
        withCode: data.withCode,
        runs: data.runs.length,
        bytes: checked.bytes,
        missingGroups,
        groups,
        warnings,
      };
    });
  }

  import(folder: string, groupId?: string, delivery?: { projectId: string; beforePublish: () => Promise<void> | void }) {
    return this.job(async (signal) => {
      if (!this.incoming) throw new Error("请先选择交接包");
      const { file, checked, data } = this.incoming;
      const { root, runs, projects } = this.ctx;
      if (!folder || !path.isAbsolute(folder)) throw new Error("请选择项目文件夹");
      folder = path.resolve(folder);
      await protectProfile(root, folder, "请换一个文件夹");
      const parent = path.dirname(folder);
      const existing = await stat(folder);
      if (existing && !existing.isDirectory()) throw new Error("请选择普通文件夹，不能选择链接");
      if (projects.findByFolder(folder)) throw new Error("文件夹已属于另一个项目，请另选文件夹");
      if (data.withCode) {
        if (folder === parent || (existing && contents(await fs.readdir(folder)).length)) throw emptyError();
      } else if (!existing) throw new Error("请为只带对话的交接包选择已有项目文件夹");
      const groups = this.ctx.groups();
      const ids = new Map(data.runs.map((m) => [m.id, randomUUID()]));
      if (delivery && (!/^p[0-9a-f-]{36}$/.test(delivery.projectId) || projects.get(delivery.projectId)))
        throw new Error("项目已接收，请核对本机列表");
      const p: Project = { id: delivery?.projectId ?? "p" + randomUUID(), name: data.name, folder, createdAt: data.createdAt, permission: "whitelist" };
      const board = portableBoard(data.board, data.runs, ids);
      const metas: RunMeta[] = data.runs.map((m) => {
        const local = groups.find((g) => g.id === m.options.groupId) ?? groups.find((g) => g.id === groupId);
        if (!local) throw new Error("原工作组不可用，请先创建并选择本机工作组");
        return { ...m, id: ids.get(m.id)!, projectId: p.id, workdir: folder, options: { ...m.options, groupId: local.id } };
      });
      const { workBytes, localBytes } = this.deviceSummary();
      for (const f of checked.files) if (f.path.startsWith("code/")) pathLength(path.join(folder, f.path.slice(5)));
      const disks: [string, number][] = [[root, localBytes]];
      if (data.withCode) disks.push([parent, workBytes]);
      await checkSpace(disks);
      const temp = await fs.mkdtemp(path.join(root, ".handover-"));
      let work: string | undefined;
      let committed = false;
      try {
        if (data.withCode) work = await fs.mkdtemp(path.join(parent, ".starweave-"));
        const code = work && path.join(work, "project");
        if (code) await fs.mkdir(code);
        const destination = (name: string) => {
          if (name.startsWith("code/")) return path.join(code!, name.slice(5));
          if (name === "repo.bundle" || name.startsWith("repos/")) return path.join(work!, name);
          const [part, old, base] = name.split("/");
          return path.join(temp, part, ids.get(old)!, part === "runs" ? "input" : base);
        };
        for (const f of checked.files) pathLength(destination(f.path));
        await readArchive(file, { signal, expected: checked.hash, destination, progress: this.report("正在写入文件") });
        signal.throwIfAborted();
        if (data.git || data.repos.length) this.report("正在恢复 Git 历史和暂存区");
        const restore = async (folder: string, name: string, git: GitSnapshot) => {
          const bundle = destination(name);
          await fs.mkdir(folder, { recursive: true });
          await restoreGit(folder, bundle, git, signal);
          await fs.unlink(bundle);
        };
        if (data.git) await restore(code!, "repo.bundle", data.git);
        for (const [i, r] of data.repos.entries()) await restore(path.join(code!, r.path), "repos/" + i + ".bundle", r.git);
        // Last of all, so that nothing above could be written through a link.
        if (process.platform !== "win32")
          for (const l of data.links) {
            const link = path.join(code!, l.path);
            await fs.mkdir(path.dirname(link), { recursive: true });
            await fs.symlink(l.target, link);
          }
        const moves: [string, string][] = [];
        const progress = this.report("正在迁移对话和附件");
        for (const [i, m] of metas.entries()) {
          const original = data.runs[i].id;
          const dir = path.join(temp, "runs", m.id);
          const dest = path.join(root, "attachments", m.id);
          const attachments = data.attachments.get(original)!;
          const digest = await copyHistory(
            path.join(dir, "input"),
            path.join(dir, "events.jsonl"),
            { ids, attachments, dest },
            signal
          );
          await fs.unlink(path.join(dir, "input"));
          m.transfer = { pending: true, from: data.folder, git: data.status, digest, planStep: board.conversations[m.id].planStep };
          await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify(m), { flag: "wx", mode: 0o600 });
          if (attachments.size) moves.push([path.join(temp, "attachments", m.id), dest]);
          moves.push([dir, path.join(root, "runs", m.id)]);
          progress(i + 1, metas.length);
        }
        const boardFile = this.ctx.boardPath(p.id);
        await fs.mkdir(path.join(temp, "board"));
        await fs.writeFile(path.join(temp, "board", path.basename(boardFile)), JSON.stringify(board), { flag: "wx", mode: 0o600 });
        moves.push([path.join(temp, "board"), path.dirname(boardFile)]);
        for (const dir of new Set(moves.map(([, to]) => path.dirname(to)))) await fs.mkdir(dir, { recursive: true });
        signal.throwIfAborted();
        // A multi-gigabyte unpack can outlive the original login. Validate
        // both peers again immediately before the synchronous commit.
        if (delivery) await delivery.beforePublish();
        signal.throwIfAborted();
        const current = this.ctx.groups();
        if (metas.some((m) => !current.some((g) => g.id === m.options!.groupId))) throw new Error("工作组已变化，请重新接收");
        publish(this.ctx, p, metas, moves, code);
        committed = true;
        runs.registerTransfer(metas);
        this.incoming = undefined;
        try {
          this.ctx.importedBoard?.(p.id, board);
          projects.notifyTransfer();
        } catch (e) {
          console.warn("[transfer] 项目已登记，界面通知未送达", e);
        }
        return p;
      } finally {
        await Promise.all([cleanup(temp, committed), work && cleanup(work, committed)]);
      }
    });
  }

  /** The project and the folder that the user picked for it, once nothing speaks against the pair. */
  private async destination(id: string, folder: string) {
    const { projects, root } = this.ctx;
    const p = projects.get(id);
    if (!p || p.removed) throw new Error("项目已移除");
    if (!folder || !path.isAbsolute(folder)) throw new Error("请选择项目文件夹");
    folder = path.resolve(folder);
    const real = (dir: string) => fs.realpath(dir).catch(() => path.resolve(dir));
    const [source, target] = [await real(p.folder), await real(folder)];
    if (source === target) throw new Error("这就是现在的项目文件夹：" + folder);
    if (!(await fs.stat(path.dirname(folder)).catch(() => undefined))?.isDirectory()) throw new Error("找不到这个位置：" + folder);
    await protectProfile(root, folder, "请换一个文件夹");
    const owner = projects.findByFolder(folder);
    if (owner && owner.id !== id) throw new Error("这个文件夹已经属于项目「" + owner.name + "」");
    return { p, folder, source, target };
  }

  async folderChoices(id: string, picked: string): Promise<FolderChoice[]> {
    const { folder, source, target } = await this.destination(id, picked);
    const names = async (dir: string) => contents(await fs.readdir(dir).catch(() => []));
    const [old, present] = [await names(source), await names(target)];
    const use = { folder, copy: false };
    if (!old.length || inside(source, target)) return [use];
    if (!present.length) return [{ folder, copy: true }, use];
    // Not empty: either the files are there already, or the user picked the folder that should hold the project.
    let free = "";
    for (let i = 1; !free && i < 10; i++) {
      const name = path.join(folder, path.basename(source) + (i > 1 ? " " + i : ""));
      const real = path.join(target, path.basename(name));
      if (real !== source && !(await names(real)).length && !this.ctx.projects.findByFolder(name)) free = name;
    }
    const copy = free ? [{ folder: free, copy: true }] : [];
    const same = old.filter((name) => present.includes(name)).length * 2 >= old.length;
    return same ? [use, ...copy] : [...copy, use];
  }

  /** Give a project another folder. The old one is never changed. */
  relocate(id: string, choice: FolderChoice) {
    return this.job(async (signal) => {
      const { p, folder, source, target } = await this.destination(id, choice.folder);
      const { projects, runs } = this.ctx;
      const old = p.folder;
      const here = (dir: string) => path.resolve(dir) === path.resolve(old);
      const metas = runs.transferMetas(id).filter((m) => here(m.workdir));
      const trees = this.ctx.workdirs?.(id) ?? [];
      const board = await this.board(id);
      const step = this.report("正在整理对话");
      const summaries = new Map<string, NonNullable<RunMeta["transfer"]>>();
      for (const [i, m] of metas.entries()) {
        const digest = new TransferDigest();
        await scanHistory(path.join(this.ctx.root, "runs", checkedId(m.id), "events.jsonl"), (e) => {
          signal.throwIfAborted();
          try {
            digest.accept(e);
          } catch {
            // Damaged records are left out of the summary. The history keeps them.
          }
        });
        summaries.set(m.id, m.transfer?.pending ? m.transfer
          : { pending: true, moved: true, from: old, planStep: board.conversations?.[m.id]?.planStep, digest: digest.finish() });
        step(i + 1, metas.length);
      }
      let work: string | undefined;
      const undo: (() => unknown)[] = [];
      try {
        if (choice.copy) {
          if (inside(source, target)) throw new Error("新文件夹在原文件夹里面，不能把文件复制到那里");
          if (!(await stat(source))?.isDirectory()) throw new Error("原项目文件夹不存在，没有文件可以复制：" + old);
          if (contents(await fs.readdir(target).catch(() => [])).length) throw emptyError();
          work = await fs.mkdtemp(path.join(path.dirname(target), ".starweave-"));
          const copy = path.join(work, "project");
          await this.copyFolder(source, copy, signal);
          undo.push(place(copy, target));
        } else if (!(await fs.stat(target).catch(() => undefined))?.isDirectory()) throw new Error("找不到这个文件夹：" + folder);
        await repairWorktrees(target, trees, signal);
        if (trees.length) undo.push(() => repairWorktrees(source, trees));
        signal.throwIfAborted();
        // From here to the end nothing waits, so no message can start in between.
        projects.setFolder(id, folder);
        undo.push(() => projects.setFolder(id, old));
        for (const m of metas) {
          undo.push(() => runs.restoreMeta(m));
          runs.relocate(m.id, folder, summaries.get(m.id)!);
        }
      } catch (error) {
        for (const back of undo.reverse()) {
          try { await back(); }
          catch (e) { console.warn("[transfer] 更改文件夹后没能完全还原", e); }
        }
        throw error;
      } finally {
        if (work) await cleanup(work, true);
      }
      try {
        projects.notifyTransfer();
      } catch (e) {
        console.warn("[transfer] 文件夹已更改，界面通知未送达", e);
      }
      return p;
    }, id);
  }

  private async board(id: string): Promise<Partial<Board>> {
    const file = this.ctx.boardPath(id);
    return (await stat(file)) ? JSON.parse(await fs.readFile(file, "utf8")) : { conversations: {}, notes: [], readUpTo: {} };
  }

  /** On the same Mac volume the files are cloned, which takes no extra space. */
  private async copyFolder(from: string, to: string, signal: AbortSignal) {
    let count = 0, shown = 0;
    this.ctx.progress?.({ label: "正在复制文件" });
    await fs.cp(from, to, {
      recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true, preserveTimestamps: true,
      mode: constants.COPYFILE_FICLONE,
      filter: async (name) => {
        signal.throwIfAborted();
        const item = await fs.lstat(name);
        if (++count - shown >= 500) this.ctx.progress?.({ label: "正在复制文件，已处理 " + (shown = count) + " 个" });
        return item.isFile() || item.isDirectory() || item.isSymbolicLink();
      },
    });
  }
}
