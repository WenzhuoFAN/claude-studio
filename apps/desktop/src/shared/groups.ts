// 工作组: who leads a conversation (组长), who discusses plans with it (副组长) and who else it may delegate
// to (组员). Only user-created teams are selectable and eligible for automatic handoff.
import type { AgentDef } from "../../../../packages/bridge/src/registry";
import type { Settings, WorkGroup } from "./types";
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

/** 工作组预设 (Settings → 工作组预设): shared by every project. */
export type GroupPresets = Pick<Settings, "groupPresets" | "defaultGroupId" | "defaultMemberOrder">;

/** Read historical conversations written before explicit work groups. */
function legacyGroup(agents: AgentDef[], order: string[] = []): WorkGroup {
  const on = agents.filter((a) => a.enabled);
  const deputy = deputyChoices(agents, "claude").find((x) => x.id === "gemini")?.id;
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length + on.findIndex((a) => a.id === id));
  return { id: LEGACY_GROUP_ID, name: "历史工作组", lead: "claude", deputy, members: posts([...on].sort((a, b) => rank(a.id) - rank(b.id)), deputy) };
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

/** Display old rosters and support legacy scripted invocations. Never substitute a deleted group. */
export function resolveGroup(ps: GroupPresets | null | undefined, id: string | undefined, agents: AgentDef[]) {
  return id === undefined || id === LEGACY_GROUP_ID ? legacyGroup(agents, ps?.defaultMemberOrder) : savedGroup(ps, id, agents);
}

/** Only the user's explicit preference can select a group for a new conversation. */
export const newGroupId = (ps: GroupPresets | null | undefined) =>
  savedGroups(ps).find(g => g.id === ps?.defaultGroupId)?.id ?? "";

export const leadName = (lead: string, agents: AgentDef[], profile?: ClaudeProfile | null) => (lead === "claude" ? effectiveClaudeProfile(profile).name : (agents.find((a) => a.id === lead)?.name ?? lead));
