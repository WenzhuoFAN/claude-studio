// Projects and their default parent are local to this device, independent of synced account settings.
// Removing a project only hides it from the list; files on disk and run logs are never touched.
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { Permission, Project } from "../shared/types";
import { DATA } from "./paths";
import { writePrivateJson } from "./profileStorage";
import { projectFolderError } from "../shared/workspace.ts";
const FILE = path.join(DATA, "projects.json");
const WORKSPACE = path.join(DATA, "workspace.json");

function checkWorkspace(dir: string) {
  try {
    if (path.isAbsolute(dir) && statSync(dir).isDirectory()) {
      accessSync(dir, constants.W_OK | constants.X_OK);
      return;
    }
  } catch { /* The disk may be offline. Keep the preference and offer a way back. */ }
  throw new Error(`默认工作区不可用或无法写入，请检查磁盘连接与权限，或在「设置 → 数据与日志」更改位置：${dir}`);
}

function newId() {
  return "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

export class ProjectStore extends EventEmitter {
  private all: Project[] = [];
  private readonly initialWorkspace: () => string;

  constructor(initialWorkspace: () => string) {
    super();
    this.initialWorkspace = initialWorkspace;
    mkdirSync(DATA, { recursive: true });
    if (existsSync(FILE)) {
      try {
        this.all = JSON.parse(readFileSync(FILE, "utf8"));
        // 1.3.31: 主管 → 组长; every member other than the 副组长 is a 组员
        for (const p of this.all)
          for (const g of p.groups ?? []) {
            g.name = g.name.replace(/主管/g, "组长");
            g.members = g.members.map((m) => ({ id: m.id, role: m.id === g.deputy ? "副组长" : "组员" }));
          }
      } catch {
        // keep a copy of the unreadable file instead of overwriting it silently
        renameSync(FILE, FILE + ".broken-" + Date.now());
        this.all = [];
      }
    }
  }

  private persist() {
    const tmp = FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.all, null, 2));
    renameSync(tmp, FILE);
  }

  private save() {
    this.persist();
    this.emit("changed", this.list());
  }

  /** The ID is allocated before staging run directories. Commit the list last. */
  commitTransfer(project: Project) {
    if (this.get(project.id) || this.findByFolder(project.folder)) throw new Error("这个项目文件夹已经使用，请另选文件夹");
    this.all.push(project);
    try { this.persist(); }
    catch (e) { this.all.pop(); throw e; }
  }

  notifyTransfer() {
    this.emit("changed", this.list());
  }

  list(): Project[] {
    return this.all.filter((p) => !p.removed);
  }

  get(id: string): Project | undefined {
    return this.all.find((p) => p.id === id);
  }

  findByFolder(folder: string): Project | undefined {
    const f = path.resolve(folder).toLowerCase();
    return this.list().find((p) => path.resolve(p.folder).toLowerCase() === f);
  }

  private workspace() {
    try {
      const { folder } = JSON.parse(readFileSync(WORKSPACE, "utf8"));
      if (typeof folder === "string" && path.isAbsolute(folder)) return { folder, builtin: false };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { folder: this.initialWorkspace(), builtin: true };
    }
    throw new Error("无法读取默认工作区，请在「设置 → 数据与日志」重新选择");
  }

  defaultWorkdir(): string {
    return this.workspace().folder;
  }

  prepareWorkspace(): string {
    const { folder: root, builtin } = this.workspace();
    // Only bootstrap the built-in folder, never recreate a disconnected volume.
    if (builtin && !existsSync(root)) mkdirSync(root, { recursive: true });
    checkWorkspace(root);
    return root;
  }

  setDefaultWorkdir(folder: string): string {
    checkWorkspace(folder);
    const dir = path.resolve(folder);
    writePrivateJson(WORKSPACE, { folder: dir });
    return dir;
  }

  create(name: string, folder?: string): Project {
    name = name.trim();
    if (!name) throw new Error("项目名称不能为空");
    const automatic = folder === undefined;
    if (automatic) {
      const error = projectFolderError(name);
      if (error) throw new Error(error);
      folder = path.join(this.prepareWorkspace(), name);
    }
    if (!folder || !path.isAbsolute(folder)) throw new Error("请选择项目文件夹（绝对路径）");
    folder = path.resolve(folder);
    const dup = this.findByFolder(folder);
    if (dup) throw new Error(`这个文件夹已经属于项目「${dup.name}」`);
    if (automatic) {
      try { mkdirSync(folder); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST")
          throw new Error("同名文件或文件夹已存在，请更改名称或选择已有文件夹");
        throw e;
      }
    } else if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`文件夹不存在：${folder}`);
    const p: Project = { id: newId(), name, folder, createdAt: Date.now() };
    try { this.commitTransfer(p); }
    catch (e) {
      if (automatic) {
        try { rmdirSync(folder); } catch { /* A nonempty folder belongs to the user. */ }
      }
      throw e;
    }
    this.emit("changed", this.list());
    return p;
  }

  rename(id: string, name: string) {
    const p = this.get(id);
    if (!p) throw new Error("没有这个项目");
    if (!name.trim()) throw new Error("项目名称不能为空");
    p.name = name.trim();
    this.save();
  }

  /** The files are somewhere else now. ProjectTransfer checks the folder and brings the conversations along. */
  setFolder(id: string, folder: string) {
    const p = this.get(id);
    if (!p || p.removed) throw new Error("没有这个项目");
    const dup = this.findByFolder(folder);
    if (dup && dup.id !== id) throw new Error(`这个文件夹已经属于项目「${dup.name}」`);
    const before = p.folder;
    p.folder = path.resolve(folder);
    try { this.persist(); }
    catch (e) { p.folder = before; throw e; }
  }

  /** Default permission for new conversations here. */
  setPermission(id: string, permission: Permission) {
    const p = this.get(id);
    if (!p) throw new Error("没有这个项目");
    p.permission = permission;
    this.save();
  }

  /** 1.3.38: the groups moved to 工作组预设 (new conversations use the last picked one, not a per-project choice). */
  dropOldGroups() {
    for (const p of this.all) {
      delete p.groupId;
      delete p.groups;
      delete p.memberOrder;
    }
    this.save();
  }

  /** A preset was deleted: projects that used it go back to the default. */
  forgetGroup(groupId: string) {
    let n = 0;
    for (const p of this.all) if (p.groupId === groupId) (delete p.groupId, n++);
    if (n) this.save();
  }

  /** 「本项目总是允许」 rules: add (on) or remove (off). */
  setAllowRules(id: string, rules: string[], on: boolean) {
    const p = this.get(id);
    if (!p) throw new Error("没有这个项目");
    const cur = new Set(p.allowRules ?? []);
    for (const r of rules) on ? cur.add(r) : cur.delete(r);
    p.allowRules = [...cur];
    this.save();
  }

  /** Hide from the list. Never deletes anything on disk; conversations stay in logs/runs. */
  remove(id: string) {
    const p = this.get(id);
    if (!p) return;
    p.removed = true;
    this.save();
  }

  /** Make sure a project exists for legacy runs; returns its id. */
  ensureLegacy(name: string, folder: string): string {
    const existing = this.all.find((p) => p.legacy);
    if (existing) return existing.id;
    mkdirSync(folder, { recursive: true });
    const p: Project = { id: newId(), name, folder: path.resolve(folder), createdAt: Date.now(), legacy: true };
    this.all.push(p);
    this.save();
    return p.id;
  }
}
