// Projects: a named folder that holds conversations (runs). Stored in <repo>/data/projects.json.
// Removing a project only hides it from the list; files on disk and run logs are never touched.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { Permission, Project, WorkGroup } from "../shared/types";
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

  private save() {
    const tmp = FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.all, null, 2));
    renameSync(tmp, FILE);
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

  /** Default permission for new conversations here. */
  setPermission(id: string, permission: Permission) {
    const p = this.get(id);
    if (!p) throw new Error("没有这个项目");
    p.permission = permission;
    this.save();
  }

  /** Create / update a work group (by id), or delete one. */
  saveGroup(id: string, g: WorkGroup | null, deleteId?: string): WorkGroup | null {
    const p = this.get(id);
    if (!p) throw new Error("没有这个项目");
    const list = [...(p.groups ?? [])];
    if (deleteId) {
      p.groups = list.filter((x) => x.id !== deleteId);
      if (p.groupId === deleteId) delete p.groupId;
      this.save();
      return null;
    }
    if (!g) return null;
    const name = String(g.name ?? "").trim().slice(0, 40);
    if (!name) throw new Error("请给工作组起个名字");
    const lead = String(g.lead ?? "").trim();
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(lead)) throw new Error("请选择组长");
    const members = (Array.isArray(g.members) ? g.members : [])
      .map((m) => ({ id: String(m?.id ?? ""), role: String(m?.role ?? "").trim().slice(0, 60) }))
      .filter((m) => /^[a-z0-9][a-z0-9-]{0,40}$/.test(m.id) && m.id !== lead && m.id !== "claude");
    const deputy = typeof g.deputy === "string" && members.some((m) => m.id === g.deputy) ? g.deputy : undefined;
    const clean: WorkGroup = { id: g.id && g.id !== "default" ? g.id : "g" + Date.now().toString(36), name, lead, ...(deputy ? { deputy } : {}), members: members.map((m) => ({ id: m.id, role: m.id === deputy ? "副组长" : "组员" })) };
    const i = list.findIndex((x) => x.id === clean.id);
    if (i >= 0) list[i] = clean;
    else list.push(clean);
    p.groups = list;
    this.save();
    return clean;
  }

  /** Work group for new conversations here. */
  setGroup(id: string, groupId: string) {
    const p = this.get(id);
    if (!p) throw new Error("没有这个项目");
    if (!groupId || groupId === "default") delete p.groupId;
    else p.groupId = groupId;
    this.save();
  }

  /** Member order of the default work group here. */
  setMemberOrder(id: string, ids: string[]) {
    const p = this.get(id);
    if (!p) throw new Error("没有这个项目");
    p.memberOrder = ids.filter((x) => /^[a-z0-9][a-z0-9-]{0,40}$/.test(x)).slice(0, 50);
    this.save();
  }

  /** 断点续传 on / off for this project. */
  setFailover(id: string, on: boolean) {
    const p = this.get(id);
    if (!p) throw new Error("没有这个项目");
    p.autoFailover = on;
    this.save();
  }

  /** Browser on / off for new conversations here. */
  setBrowser(id: string, on: boolean) {
    const p = this.get(id);
    if (!p) throw new Error("没有这个项目");
    p.browser = on;
    this.save();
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
