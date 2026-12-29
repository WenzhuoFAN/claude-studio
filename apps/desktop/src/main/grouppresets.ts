// 工作组预设 (Settings → 工作组预设): work groups shared by every project, kept in settings.json. The right panel
// only picks one. Before 1.3.38 groups were saved per project; those move here once (same ids, so conversations
// that used them keep their group).
import { EventEmitter } from "node:events";
import type { AgentDef, GroupPresets, WorkGroup } from "../shared/types";
import { LEGACY_GROUP_ID, memberPool, newGroupId, savedGroups } from "../shared/groups";
import { loadSettings, saveSettings } from "./settings";
import type { ProjectStore } from "./projects";

const ID = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const presetEvents = new EventEmitter();

export function getPresets(): GroupPresets {
  const s = loadSettings();
  return { groupPresets: savedGroups(s), defaultGroupId: newGroupId(s) || undefined, defaultMemberOrder: s.defaultMemberOrder ?? [], defaultGroup: s.defaultGroup };
}
const changed = () => presetEvents.emit("changed", getPresets());

/** Freeze a customized built-in roster as an ordinary preset once per profile.
 * Keep old metadata for conversation history even after this preset is removed.
 */
export function migrateCustomGroup(agents: AgentDef[]) {
  const s = loadSettings();
  // Earlier releases saved the member order before the roster was editable.
  const own = s.defaultGroup ?? {};
  if (own.migratedId || !(own.name || own.lead || own.deputy !== undefined || own.without?.length || s.defaultMemberOrder?.length)) return;
  const list = savedGroups(s);
  let id = "previous-default";
  for (let n = 2; list.some(g => g.id === id); n++) id = "previous-default-" + n;
  // A disabled lead or member may be re-enabled on another device. Preserve
  // explicit choices before adding agents that used to join automatically.
  const lead = own.lead || "claude";
  const roster = [...(s.defaultMemberOrder ?? []), ...memberPool(agents, lead).map(a => a.id)];
  if (own.deputy) roster.push(own.deputy);
  const ids = [...new Set(roster)]
    .filter(id => id !== lead && !own.without?.includes(id));
  const choice = own.deputy ?? "gemini";
  const deputy = choice && ids.includes(choice) ? choice : undefined;
  list.splice(own.index ?? 0, 0, {
    id, name: own.name || "原默认工作组", lead, deputy,
    members: ids.map(id => ({ id, role: id === deputy ? "副组长" : "组员" })),
  });
  saveSettings({
    groupPresets: list,
    defaultGroup: { ...own, migratedId: id },
    defaultGroupId: !s.defaultGroupId || s.defaultGroupId === LEGACY_GROUP_ID ? id : s.defaultGroupId,
  });
}

/** Deleting a preset clears its preference without changing historical conversations. */
export function savePreset(g: WorkGroup | null, deleteId: string | undefined, projects: ProjectStore, _agents: AgentDef[]): WorkGroup | null {
  if (g?.id === LEGACY_GROUP_ID || deleteId === LEGACY_GROUP_ID) throw new Error("请使用自建工作组");
  const s = loadSettings();
  const list = savedGroups(s);
  if (deleteId) {
    saveSettings({
      groupPresets: list.filter((x) => x.id !== deleteId),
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

export function orderPresets(ids: string[]) {
  const list = savedGroups(loadSettings());
  const rank = (id: string) => (ids.includes(id) ? ids.indexOf(id) : ids.length);
  saveSettings({ groupPresets: list.sort((a, b) => rank(a.id) - rank(b.id)) });
  changed();
}

/** An empty ID lets the user choose each time. */
export function setDefaultPreset(id: string) {
  if (id && !savedGroups(loadSettings()).some(g => g.id === id)) throw new Error("没有这个工作组预设");
  saveSettings({ defaultGroupId: id || undefined });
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
