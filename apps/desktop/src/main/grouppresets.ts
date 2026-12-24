// 工作组预设 (Settings → 工作组预设): work groups shared by every project, kept in settings.json. The right panel
// only picks one. Before 1.3.38 groups were saved per project; those move here once (same ids, so conversations
// that used them keep their group).
import { EventEmitter } from "node:events";
import type { AgentDef, GroupPresets, WorkGroup } from "../shared/types";
import { DEFAULT_GROUP_ID, defaultGroup, memberPool } from "../shared/groups";
import { loadSettings, saveSettings } from "./settings";
import type { ProjectStore } from "./projects";

const ID = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const presetEvents = new EventEmitter();

export function getPresets(): GroupPresets {
  const s = loadSettings();
  return { groupPresets: s.groupPresets ?? [], defaultGroupId: s.defaultGroupId, defaultMemberOrder: s.defaultMemberOrder ?? [], defaultGroup: s.defaultGroup };
}
const changed = () => presetEvents.emit("changed", getPresets());

/**
 * Create / update a preset (by id), or delete one (projects and the default that used it go back to 默认). The
 * built-in 默认 cannot be deleted: it goes back to its first state and stays at its place.
 */
export function savePreset(g: WorkGroup | null, deleteId: string | undefined, projects: ProjectStore, agents: AgentDef[]): WorkGroup | null {
  const s = loadSettings();
  const list = [...(s.groupPresets ?? [])];
  const own = s.defaultGroup ?? {};
  if (deleteId === DEFAULT_GROUP_ID) {
    saveSettings({ defaultGroup: { index: own.index }, defaultMemberOrder: undefined });
    changed();
    return null;
  }
  if (deleteId) {
    const place = own.index ?? 0;
    const above = list.slice(0, place).some((x) => x.id === deleteId);
    saveSettings({
      groupPresets: list.filter((x) => x.id !== deleteId),
      ...(above ? { defaultGroup: { ...own, index: place - 1 } } : {}),
      ...(s.defaultGroupId === deleteId ? { defaultGroupId: undefined } : {}),
    });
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
    .filter((id, i, a) => ID.test(id) && id !== lead && a.indexOf(id) === i);
  const deputy = typeof g.deputy === "string" && members.includes(g.deputy) ? g.deputy : undefined;
  if (g.id === DEFAULT_GROUP_ID) {
    // Only what differs from the built-in group is kept, so that agents switched on later still join it.
    const first = defaultGroup(agents, [], { lead });
    const pool = memberPool(agents, lead).map((a) => a.id);
    const off = own.without?.filter((id) => id !== lead && !pool.includes(id)) ?? [];
    const next = {
      index: own.index,
      name: name === first.name ? undefined : name,
      lead: lead === "claude" ? undefined : lead,
      deputy: deputy === first.deputy ? undefined : (deputy ?? ""),
      without: [...off, ...pool.filter((id) => !members.includes(id))],
    };
    saveSettings({ defaultGroup: next, defaultMemberOrder: members });
    changed();
    return defaultGroup(agents, members, next);
  }
  const clean: WorkGroup = {
    id: g.id && ID.test(g.id) ? g.id : "g" + Date.now().toString(36),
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

/** Order of the list in 设置, the built-in 默认 included. */
export function orderPresets(ids: string[]) {
  const s = loadSettings();
  const list = s.groupPresets ?? [];
  const rank = (id: string) => (ids.includes(id) ? ids.indexOf(id) : ids.length);
  saveSettings({
    groupPresets: [...list].sort((a, b) => rank(a.id) - rank(b.id)),
    defaultGroup: { ...s.defaultGroup, index: list.filter((g) => rank(g.id) < rank(DEFAULT_GROUP_ID)).length },
  });
  changed();
}

/** Preset for new conversations (the one picked last in the right panel). */
export function setDefaultPreset(id: string) {
  const ok = !id || id === DEFAULT_GROUP_ID || (loadSettings().groupPresets ?? []).some((g) => g.id === id);
  if (!ok) throw new Error("没有这个工作组预设");
  saveSettings({ defaultGroupId: !id || id === DEFAULT_GROUP_ID ? undefined : id });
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
