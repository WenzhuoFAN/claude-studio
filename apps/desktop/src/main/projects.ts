// Projects: a named folder that holds conversations (runs). Stored in <repo>/data/projects.json.
// Removing a project only hides it from the list; files on disk and run logs are never touched.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { Permission, Project } from "../shared/types";
import { DATA } from "./paths";
const FILE = path.join(DATA, "projects.json");

function newId() {
  return "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

export class ProjectStore extends EventEmitter {
  private all: Project[] = [];

  constructor() {
    super();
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

  create(name: string, folder: string): Project {
    name = name.trim();
    if (!name) throw new Error("项目名称不能为空");
    if (!folder || !path.isAbsolute(folder)) throw new Error("请选择项目文件夹（绝对路径）");
    folder = path.resolve(folder);
    if (!existsSync(folder)) throw new Error(`文件夹不存在：${folder}`);
    const dup = this.findByFolder(folder);
    if (dup) throw new Error(`这个文件夹已经属于项目「${dup.name}」`);
    const p: Project = { id: newId(), name, folder, createdAt: Date.now() };
    this.all.push(p);
    this.save();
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
