import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, promises as fs, readdirSync, renameSync, rmdirSync } from "node:fs";
import path from "node:path";
import type { Board, Project, RunMeta, TransferImport, TransferPreview, TransferProgress } from "../shared/types";
import type { ProjectStore } from "./projects";
import type { RunManager } from "./runs";
import { readArchive, writeArchive, type ArchiveSource, type CheckedArchive } from "./transferArchive.ts";
import {
  checkWorktrees,
  readGitStatus,
  restoreGit,
  scanCode,
  selectCode,
  validateGit,
  writeBundle,
  type CodeScan,
  type GitSnapshot,
} from "./transferGit.ts";
import { checkedId, copyHistory, portableBoard, portableMeta } from "./transferRecords.ts";

type Context = {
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
async function protectProfile(root: string, folder: string, advice: string) {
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
    !Array.isArray(m.runs)
  )
    throw invalid();
  const runs = m.runs.map((r) => portableMeta(r as RunMeta));
  const ids = new Map(runs.map((r) => [r.id, r.id]));
  const histories = new Set(ids.keys());
  const attachments = new Map(runs.map((r) => [r.id, new Map<string, number>()]));
  const git = m.git ? validateGit(m.git) : undefined;
  if (ids.size !== runs.length || (git && !m.withCode)) throw invalid();
  let bundle = false;
  for (const f of files) {
    const [kind, id, name, ...rest] = f.path.split("/");
    if (m.withCode && kind === "code" && id) continue;
    if (f.path === "repo.bundle" && git) {
      bundle = true;
      continue;
    }
    if (!ids.has(id) || rest.length) throw invalid();
    if (kind === "runs" && name === "events.jsonl" && histories.delete(id)) continue;
    if (kind === "attachments" && name) {
      attachments.get(id)!.set(name, f.size);
      continue;
    }
    throw invalid();
  }
  if (histories.size || bundle !== !!git) throw invalid();
  return {
    name: m.name,
    createdAt: m.createdAt,
    folder: m.folder,
    withCode: m.withCode,
    runs,
    git,
    status: summary(git ?? m.status),
    board: portableBoard(m.board, runs, ids),
    attachments,
  };
}

async function checkSpace(dirs: [string, number][]) {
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

const emptyError = () => new Error("请选择新文件夹或空文件夹，不会覆盖已有文件");
function pathLength(name: string) {
  if (process.platform === "win32" ? name.length >= 260 : Buffer.byteLength(name) >= 1024)
    throw new Error("路径过长，请缩短文件名或选择更短的目标路径：" + name);
}

// All files are prepared on their destination volumes. The final, synchronous
// section makes no copy, never replaces a non-empty directory, and undoes its
// own renames if the atomic project list write fails.
function publish(ctx: Context, p: Project, metas: RunMeta[], moves: [string, string][], code?: string) {
  const done: [string, string][] = [];
  let originalMode: number | undefined;
  try {
    if (metas.some((m) => ctx.runs.meta(m.id))) throw new Error("对话编号冲突，请重试");
    if (code) {
      const previous = lstatSync(p.folder, { throwIfNoEntry: false });
      if (previous) {
        if (!previous.isDirectory() || readdirSync(p.folder).length) throw emptyError();
        // Windows cannot rename a directory over an empty directory.
        if (process.platform === "win32") rmdirSync(p.folder);
        originalMode = previous.mode;
      }
      moves.push([code, p.folder]);
    }
    for (const [from, to] of moves) {
      if (to !== p.folder && lstatSync(to, { throwIfNoEntry: false })) throw new Error("目标已存在，请重试");
      renameSync(from, to);
      done.push([from, to]);
    }
    ctx.projects.commitTransfer(p);
  } catch (error) {
    for (const [from, to] of done.reverse()) renameSync(to, from);
    if (originalMode !== undefined && !existsSync(p.folder)) mkdirSync(p.folder, { mode: originalMode });
    throw error;
  }
}

export class ProjectTransfer {
  private ctx: Context;
  private active?: AbortController;
  private previewed?: { id: string; stamp: string; codeStamp: string };
  private finished?: Promise<void>;
  private incoming?: { file: string; checked: CheckedArchive; data: ReturnType<typeof checkContents> };
  constructor(ctx: Context) {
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
    for (const m of metas) {
      if (m.workdir !== p.folder && (!m.isolatedModule || existsSync(m.workdir))) workdirs.push(m.workdir);
    }
    const exists = await stat(p.folder);
    if (exists || workdirs.length) await checkWorktrees(p.folder, workdirs, signal);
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
      for (const name of await fs.readdir(dir)) {
        const source = path.join(dir, name);
        const item = await fs.lstat(source);
        if (!item.isFile()) throw new Error("附件不是普通文件：" + source);
        attachments.push({ path: "attachments/" + run + "/" + name, source, root: dir, size: item.size, mode: 0o644 });
      }
    }
    let scan: CodeScan | undefined, codeError: string | undefined;
    if (includeCode) {
      try {
        if (!exists) throw new Error("原项目文件夹不存在");
        await protectProfile(root, p.folder, "不能连代码一起打包，可以改选「只带对话」");
        scan = await scanCode(p.folder, signal);
      } catch (e: any) {
        signal.throwIfAborted();
        codeError = e.message;
      }
    }
    const view: TransferPreview = {
      name: p.name,
      runs: metas.length,
      attachmentBytes: size(attachments),
      codeBytes: size(scan?.files ?? []) + (scan?.git?.bytes ?? 0),
      optional: scan?.optional ?? [],
      warnings: scan?.warnings ?? [],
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
      hash.update(JSON.stringify(scan.git ?? null));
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
      this.report("正在核对项目状态");
      const preview = this.previewed;
      if (preview?.id !== id || !Array.isArray(selected)) throw new Error("请先打开导出清单");
      const { p, metas, attachments, histories, scan, view, stamp, codeStamp } = await this.inventory(id, signal, withCode);
      if (withCode && !scan) throw new Error(view.codeError);
      if (preview.stamp !== stamp || (withCode && preview.codeStamp !== codeStamp))
        throw new Error("清单已改变，请关闭窗口后重新导出");
      const parent = await fs.realpath(path.dirname(file));
      if (existsSync(p.folder) && inside(await fs.realpath(p.folder), parent)) throw new Error("请将交接包保存到项目目录之外");
      if (await stat(file)) throw new Error("交接包已存在，请选择新的文件名");
      const chosen = scan ? await selectCode(p.folder, scan, selected, signal) : [];
      const git = scan?.git;
      await checkSpace([[parent, size(attachments) + size(chosen) + 2 * (size(histories) + (git?.bytes ?? 0))]]);
      const temp = await fs.mkdtemp(path.join(parent, ".starweave-"));
      let committed = false;
      try {
        const staging = path.join(temp, "data");
        await fs.mkdir(staging);
        const sources: ArchiveSource[] = [...attachments];
        const runs = metas.map(portableMeta);
        const ids = new Map(runs.map((m) => [m.id, m.id]));
        const boardFile = this.ctx.boardPath(id);
        const board = portableBoard(
          (await stat(boardFile)) ? JSON.parse(await fs.readFile(boardFile, "utf8")) : { conversations: {}, notes: [], readUpTo: {} },
          runs,
          ids
        );
        const status = git ?? (existsSync(p.folder) ? await readGitStatus(p.folder, signal) : undefined);
        const data: PackageData = {
          name: p.name,
          folder: p.folder,
          createdAt: p.createdAt,
          withCode,
          board,
          runs,
          git,
          status: summary(status),
        };
        if (git) {
          this.report("正在打包本地分支、标签和储藏");
          const source = path.join(staging, "repo.bundle");
          await writeBundle(p.folder, source, git, signal);
          sources.push({ source, path: "repo.bundle", size: (await fs.stat(source)).size, mode: 0o644 });
        }
        const progress = this.report("正在整理对话");
        for (const [i, h] of histories.entries()) {
          const source = path.join(staging, "events-" + i);
          const prefix = "attachments/" + runs[i].id + "/";
          const map = new Map(attachments.filter((a) => a.path.startsWith(prefix)).map((a) => [a.path.slice(prefix.length), a.size]));
          await copyHistory(h.source, source, { ids, attachments: map }, signal);
          sources.push({ ...h, source, size: (await fs.stat(source)).size });
          progress(i + 1, histories.length);
        }
        for (const f of chosen) sources.push({ ...f, source: path.join(p.folder, f.path), root: p.folder, path: "code/" + f.path });
        const tmp = path.join(temp, "project.part");
        const expected = await writeArchive(tmp, this.ctx.version, data, sources, { signal, progress: this.report("正在打包") });
        await rm(staging);
        checkContents(await readArchive(tmp, { signal, expected, progress: this.report("正在校验交接包") }));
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
      if (data.git) warnings.push("需要本机 Git。远程地址、钩子和登录信息不会恢复。");
      if (process.platform === "win32" && checked.files.some((f) => f.mode === 0o755))
        warnings.push("Windows 不使用 Unix 可执行权限，文件内容和换行符原样保留。");
      this.incoming = { file, checked, data };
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

  import(folder: string, groupId?: string) {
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
        if (folder === parent || (existing && (await fs.readdir(folder)).length)) throw emptyError();
      } else if (!existing) throw new Error("请为只带对话的交接包选择已有项目文件夹");
      const groups = this.ctx.groups();
      const ids = new Map(data.runs.map((m) => [m.id, randomUUID()]));
      const p: Project = { id: "p" + randomUUID(), name: data.name, folder, createdAt: data.createdAt, permission: "whitelist" };
      const board = portableBoard(data.board, data.runs, ids);
      const metas: RunMeta[] = data.runs.map((m) => {
        const local = groups.find((g) => g.id === m.options.groupId) ?? groups.find((g) => g.id === groupId);
        if (!local) throw new Error("原工作组不可用，请先创建并选择本机工作组");
        return { ...m, id: ids.get(m.id)!, projectId: p.id, workdir: folder, options: { ...m.options, groupId: local.id } };
      });
      let workBytes = 0,
        localBytes = 0;
      for (const f of checked.files) {
        if (f.path.startsWith("code/")) {
          pathLength(path.join(folder, f.path.slice(5)));
          workBytes += f.size + 4096;
        } else if (f.path === "repo.bundle") workBytes += f.size * 3;
        else localBytes += f.size * (f.path.startsWith("runs/") ? 3 : 1) + 4096;
      }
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
        const bundle = work && path.join(work, "repo.bundle");
        const destination = (name: string) => {
          if (name.startsWith("code/")) return path.join(code!, name.slice(5));
          if (name === "repo.bundle") return bundle!;
          const [part, old, base] = name.split("/");
          return path.join(temp, part, ids.get(old)!, part === "runs" ? "input" : base);
        };
        for (const f of checked.files) pathLength(destination(f.path));
        await readArchive(file, { signal, expected: checked.hash, destination, progress: this.report("正在写入文件") });
        signal.throwIfAborted();
        if (data.git) {
          this.report("正在恢复 Git 历史和暂存区");
          await restoreGit(code!, bundle!, data.git, signal);
          await fs.unlink(bundle!);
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
        const current = this.ctx.groups();
        if (metas.some((m) => !current.some((g) => g.id === m.options!.groupId))) throw new Error("工作组已变化，请重新导入");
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
}
