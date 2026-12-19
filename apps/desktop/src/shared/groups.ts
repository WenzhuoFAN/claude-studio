// 工作组: who leads a conversation (组长), who discusses plans with it (副组长) and who else it may delegate
// to (组员). The default group is the app's usual setup (Claude 组长, Gemini 副组长, everyone else 组员);
// projects can add their own. Work is split by each member's strengths and live status, not by fixed posts.
import type { AgentDef } from "../../../../packages/bridge/src/registry";
import type { Settings, WorkGroup } from "./types";
import { DEFAULT_CLAUDE_PROFILE, effectiveClaudeProfile, type ClaudeProfile } from "./claudeProfile.ts";

export const DEFAULT_GROUP_ID = "default";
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
  const kind = leadKind(a);
  return kind === "coordinator" ? a.type === "openai" : !!kind;
}

export function leadChoices(agents: AgentDef[]): { id: string; name: string }[] {
  return [
    { id: "claude", name: "Claude" },
    ...agents.filter(leadKind).map((a) => ({ id: a.id, name: a.name })),
  ];
}
/** The deputy is called in read-only mode. */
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

/** The built-in group: Claude 组长, Gemini 副组长 (when it is on), the rest 组员, in the saved order. */
export function defaultGroup(agents: AgentDef[], order: string[] = []): WorkGroup {
  const on = agents.filter((a) => a.enabled);
  const deputy = deputyChoices(agents, "claude").find((x) => x.id === "gemini")?.id;
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length + on.findIndex((a) => a.id === id));
  return { id: DEFAULT_GROUP_ID, name: "默认", lead: "claude", deputy, members: posts([...on].sort((a, b) => rank(a.id) - rank(b.id)), deputy) };
}

/** A saved group as it runs now: members that were removed or switched off are left out, posts filled in. */
function normalize(g: WorkGroup, agents: AgentDef[]): WorkGroup {
  const on = new Set(memberPool(agents, g.lead).map((a) => a.id));
  const members = g.members.filter((m) => on.has(m.id));
  const deputy = members.some((m) => m.id === g.deputy) && deputyChoices(agents, g.lead).some(d => d.id === g.deputy) ? g.deputy : undefined;
  return { ...g, deputy, members: posts(members, deputy) };
}

/** Every preset (the built-in 默认 first). */
export function allGroups(ps: GroupPresets | null | undefined, agents: AgentDef[]): WorkGroup[] {
  return [defaultGroup(agents, ps?.defaultMemberOrder), ...(ps?.groupPresets ?? []).map((g) => normalize(g, agents))];
}

/** The group with this id (the built-in one when there is no id, or the preset was deleted). */
export function resolveGroup(ps: GroupPresets | null | undefined, groupId: string | undefined, agents: AgentDef[]): WorkGroup {
  const g = groupId && groupId !== DEFAULT_GROUP_ID ? ps?.groupPresets?.find((x) => x.id === groupId) : undefined;
  return g ? normalize(g, agents) : defaultGroup(agents, ps?.defaultMemberOrder);
}

/** Preset new conversations use: the one picked last. */
export const newGroupId = (ps: GroupPresets | null | undefined) => ps?.defaultGroupId || DEFAULT_GROUP_ID;

export const leadName = (lead: string, agents: AgentDef[], profile?: ClaudeProfile | null) => (lead === "claude" ? effectiveClaudeProfile(profile).name : (agents.find((a) => a.id === lead)?.name ?? lead));
