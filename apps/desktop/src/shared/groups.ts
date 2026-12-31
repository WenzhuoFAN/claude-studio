// Selectable work groups are user presets. The legacy roster is also used by managed projects.
import type { AgentDef } from "../../../../packages/bridge/src/registry";
import type { DefaultGroup, GroupPresets, WorkGroup } from "./types";
import { DEFAULT_CLAUDE_PROFILE, effectiveClaudeProfile, type ClaudeProfile } from "./claudeProfile.ts";

export const LEGACY_GROUP_ID = "default";
export const MEMBER_ROLE = "组员";
export const DEPUTY_ROLE = "副组长";

export const isAgyAgent = (a: AgentDef) => a.builtin === "gemini" || (a.type === "cli" && /(^|[\\/])agy(\.exe)?$/i.test(a.cli?.exe ?? ""));
/** Native leads drive MCP themselves. Other adapters make decisions through the bridge. */
export function leadKind(a?: AgentDef) {
  if (!a?.enabled) return;
  if (a.builtin === "codex") return "codex";
  if (isAgyAgent(a)) return "agy";
  if (a.builtin === "deepseek" || (a.type === "cli" && a.cli?.exe) || (a.type === "openai" && a.openai?.model && a.openai.baseUrl)) return "coordinator";
}

export function canLeadPlan(a: AgentDef) {
  return !!leadKind(a);
}

export function leadChoices(agents: AgentDef[]): { id: string; name: string }[] {
  return [
    { id: "claude", name: "Claude" },
    ...agents.filter(leadKind).map((a) => ({ id: a.id, name: a.name })),
  ];
}
/** The deputy can be any eligible coordinator, using the conversation's permissions. */
export const deputyChoices = (agents: AgentDef[], lead: string) => leadChoices(agents.filter(canLeadPlan)).filter((x) => x.id !== lead);

/** Claude as a member of a group someone else leads (it is not in the agent registry: it is always there). */
export const CLAUDE_MEMBER: AgentDef = { id: "claude", type: "builtin", ...DEFAULT_CLAUDE_PROFILE, canEdit: true, canRun: true, enabled: true };
export function claudeMemberProfile(profile?: ClaudeProfile | null): AgentDef {
  const { name, color, role } = effectiveClaudeProfile(profile);
  return { ...CLAUDE_MEMBER, name, color, role };
}
/** Everyone who can be a member of a group led by `lead`. */
export const memberPool = (agents: AgentDef[], lead: string): AgentDef[] => [...(lead === "claude" ? [] : [CLAUDE_MEMBER]), ...agents.filter((a) => a.enabled && a.id !== lead)];

/** Members with their post: 副组长 or 组员. */
function posts(members: { id: string }[], deputy?: string) {
  return members.map((m) => ({ id: m.id, role: m.id === deputy ? DEPUTY_ROLE : MEMBER_ROLE }));
}

/** Reconstruct the historical roster for display and managed project sessions. */
export function defaultGroup(agents: AgentDef[], order: string[] = [], own: DefaultGroup = {}): WorkGroup {
  const lead = leadChoices(agents).find((x) => x.id === own.lead)?.id ?? "claude";
  const on = memberPool(agents, lead).filter((a) => !own.without?.includes(a.id));
  const deputy = deputyChoices(agents, lead).find((x) => x.id === (own.deputy ?? "gemini") && on.some((a) => a.id === x.id))?.id;
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length + on.findIndex((a) => a.id === id));
  return { id: LEGACY_GROUP_ID, name: own.name || "默认", lead, deputy, members: posts([...on].sort((a, b) => rank(a.id) - rank(b.id)), deputy) };
}

/** A saved group as it runs now: members that were removed or switched off are left out, posts filled in. */
function normalize(g: WorkGroup, agents: AgentDef[]): WorkGroup {
  const on = new Set(memberPool(agents, g.lead).map((a) => a.id));
  const members = g.members.filter((m) => on.has(m.id));
  const deputy = members.some((m) => m.id === g.deputy) && deputyChoices(agents, g.lead).some(d => d.id === g.deputy) ? g.deputy : undefined;
  return { ...g, deputy, members: posts(members, deputy) };
}

export function savedGroups(ps: GroupPresets | null | undefined) {
  return (ps?.groupPresets ?? []).filter(g => g.id && g.id !== LEGACY_GROUP_ID);
}

export function allGroups(ps: GroupPresets | null | undefined, agents: AgentDef[]): WorkGroup[] {
  return savedGroups(ps).map(g => normalize(g, agents));
}

export function savedGroup(ps: GroupPresets | null | undefined, id: string | undefined, agents: AgentDef[]) {
  const group = savedGroups(ps).find(g => g.id === id);
  return group && normalize(group, agents);
}

/** Old conversations may lack an ID. Never substitute a deleted or unselected preset. */
export function resolveGroup(ps: GroupPresets | null | undefined, id: string | undefined, agents: AgentDef[]) {
  return id === undefined || id === LEGACY_GROUP_ID
    ? defaultGroup(agents, ps?.defaultMemberOrder, ps?.defaultGroup)
    : savedGroup(ps, id, agents);
}

/** The group of a conversation that 项目统筹 set up. Its lead is pinned, its members are those of a preset of the user:
 * the chosen one, else (also for conversations from before 2.8.2) one with this lead, else the one for new conversations.
 * Everybody who is switched on takes part only while there is no preset at all. */
export function managedGroup(ps: GroupPresets | null | undefined, agents: AgentDef[], lead: string, groupId?: string, coordinator?: boolean): WorkGroup {
  const groups = allGroups(ps, agents);
  const first = groups.find(g => g.id === ps?.defaultGroupId);
  const group = groups.find(g => g.id === groupId) ?? (first?.lead === lead ? first : groups.find(g => g.lead === lead)) ?? first ?? groups[0];
  if (!group) return { ...defaultGroup(agents, [], { lead }), lead, name: coordinator ? "项目统筹" : "项目模块" };
  if (group.lead === lead) return group;
  return normalize({ ...group, lead, members: posts([{ id: group.lead }, ...group.members].filter(m => m.id !== lead)) }, agents);
}

export const newGroupId = (ps: GroupPresets | null | undefined) =>
  savedGroups(ps).find(g => g.id === ps?.defaultGroupId)?.id ?? "";

export const leadName = (lead: string, agents: AgentDef[], profile?: ClaudeProfile | null) => (lead === "claude" ? effectiveClaudeProfile(profile).name : (agents.find((a) => a.id === lead)?.name ?? lead));
