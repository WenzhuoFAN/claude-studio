// 工作组预设 (Settings → 工作组预设): work groups shared by every project, kept in settings.json. The right panel
// only picks one. Before 1.3.38 groups were saved per project; those move here once (same ids, so conversations
// that used them keep their group).
import { EventEmitter } from "node:events";
import type { WorkGroup } from "../shared/types";
import type { GroupPresets } from "../shared/groups";
import { loadSettings, saveSettings } from "./settings";
import type { ProjectStore } from "./projects";

const ID = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const presetEvents = new EventEmitter();

export function getPresets(): GroupPresets {
  const s = loadSettings();
  return { groupPresets: s.groupPresets ?? [], defaultGroupId: s.defaultGroupId, defaultMemberOrder: s.defaultMemberOrder ?? [] };
}
const changed = () => presetEvents.emit("changed", getPresets());

/** Create / update a preset (by id), or delete one (projects and the default that used it go back to 默认). */
export function savePreset(g: WorkGroup | null, deleteId: string | undefined, projects: ProjectStore): WorkGroup | null {
  const list = [...(loadSettings().groupPresets ?? [])];
  if (deleteId) {
    const s = loadSettings();
    saveSettings({ groupPresets: list.filter((x) => x.id !== deleteId), ...(s.defaultGroupId === deleteId ? { defaultGroupId: undefined } : {}) });
    projects.forgetGroup(deleteId);
    changed();
    return null;
  }
  if (!g) return null;
  const name = String(g.name ?? "").trim().slice(0, 40);
  if (!name) throw new Error("请给工作组起个名字");
  const lead = String(g.lead ?? "").trim();
  if (!ID.test(lead)) throw new Error("请选择组长");
  const members = (Array.isArray(g.members) ? g.members : [])
    .map((m) => String(m?.id ?? ""))
    .filter((id, i, a) => ID.test(id) && id !== lead && id !== "claude" && a.indexOf(id) === i);
  const deputy = typeof g.deputy === "string" && members.includes(g.deputy) ? g.deputy : undefined;
  const clean: WorkGroup = {
    id: g.id && g.id !== "default" && ID.test(g.id) ? g.id : "g" + Date.now().toString(36),
    name,
    lead,
    ...(deputy ? { deputy } : {}),
    members: members.map((id) => ({ id, role: id === deputy ? "副组长" : "组员" })),
  };
  const i = list.findIndex((x) => x.id === clean.id);
  if (i >= 0) list[i] = clean;
  else list.push(clean);
  saveSettings({ groupPresets: list });
  changed();
  return clean;
}

/** Order of the presets in the list (drag in 设置). */
export function orderPresets(ids: string[]) {
  const list = loadSettings().groupPresets ?? [];
  const rank = (id: string) => (ids.includes(id) ? ids.indexOf(id) : ids.length);
  saveSettings({ groupPresets: [...list].sort((a, b) => rank(a.id) - rank(b.id)) });
  changed();
}

/** Preset for new conversations (the one picked last in the right panel). */
export function setDefaultPreset(id: string) {
  const ok = !id || id === "default" || (loadSettings().groupPresets ?? []).some((g) => g.id === id);
  if (!ok) throw new Error("没有这个工作组预设");
  saveSettings({ defaultGroupId: !id || id === "default" ? undefined : id });
  changed();
}

/** Member order of the built-in 默认 group (who takes over first). */
export function setDefaultOrder(ids: string[]) {
  saveSettings({ defaultMemberOrder: ids.filter((x) => ID.test(x)).slice(0, 50) });
  changed();
}

/** 1.3.38: per-project groups → presets (once). Identical groups become one; ids are kept, so conversations keep their group. */
export function migrateProjectGroups(projects: ProjectStore) {
  const s = loadSettings();
  if (s.groupPresets !== undefined) return;
  const list: WorkGroup[] = [];
  let order: string[] | undefined;
  for (const p of projects.list()) {
    if (!order && p.memberOrder?.length) order = p.memberOrder;
    for (const g of p.groups ?? []) {
      const key = (x: WorkGroup) => JSON.stringify([x.name, x.lead, x.deputy ?? "", x.members.map((m) => m.id)]);
      const same = list.find((x) => key(x) === key(g));
      if (!same && !list.some((x) => x.id === g.id)) list.push({ ...g, members: g.members.map((m) => ({ id: m.id, role: m.id === g.deputy ? "副组长" : "组员" })) });
    }
  }
  saveSettings({ groupPresets: list, ...(order ? { defaultMemberOrder: order } : {}) });
  projects.dropOldGroups();
}
