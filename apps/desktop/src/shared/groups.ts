// 工作组: who leads a conversation (组长), who discusses plans with it (副组长) and who else it may delegate
// to (组员). The default group is the app's usual setup (Claude 组长, Gemini 副组长, everyone else 组员);
// projects can add their own. Work is split by each member's strengths and live status, not by fixed posts.
import type { AgentDef } from "../../../../packages/bridge/src/registry";
import type { Project, WorkGroup } from "./types";

export const DEFAULT_GROUP_ID = "default";
export const MEMBER_ROLE = "组员";
export const DEPUTY_ROLE = "副组长";

/** Agents that can lead: Claude, Codex, or a Gemini agent that runs Antigravity CLI. */
export const isAgyAgent = (a: AgentDef) => a.builtin === "gemini" || (a.type === "cli" && /(^|[\\/])agy(\.exe)?$/i.test(a.cli?.exe ?? ""));
export function leadChoices(agents: AgentDef[]): { id: string; name: string }[] {
  return [
    { id: "claude", name: "Claude" },
    ...agents.filter((a) => a.enabled && (a.builtin === "codex" || isAgyAgent(a))).map((a) => ({ id: a.id, name: a.name })),
  ];
}
/** Who can be 副组长: a member that can lead too (ChatGPT / Gemini), other than the 组长. */
export const deputyChoices = (agents: AgentDef[], lead: string) => leadChoices(agents).filter((x) => x.id !== "claude" && x.id !== lead);

/** Members with their post: 副组长 or 组员. */
function posts(members: { id: string }[], deputy?: string) {
  return members.map((m) => ({ id: m.id, role: m.id === deputy ? DEPUTY_ROLE : MEMBER_ROLE }));
}

/** The default group: Claude 组长, Gemini 副组长 (when it is on), the rest 组员. */
export function defaultGroup(agents: AgentDef[]): WorkGroup {
  const on = agents.filter((a) => a.enabled);
  const deputy = deputyChoices(agents, "claude").find((x) => x.id === "gemini")?.id;
  return { id: DEFAULT_GROUP_ID, name: "默认", lead: "claude", deputy, members: posts(on, deputy) };
}

/** The default group in this project's member order (who takes over first). */
function projectDefault(p: Project | null | undefined, agents: AgentDef[]): WorkGroup {
  const g = defaultGroup(agents);
  const order = p?.memberOrder ?? [];
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length + g.members.findIndex((m) => m.id === id));
  return { ...g, members: [...g.members].sort((a, b) => rank(a.id) - rank(b.id)) };
}

/** A saved group as it runs now: members that were removed or switched off are left out, posts filled in. */
function normalize(g: WorkGroup, agents: AgentDef[]): WorkGroup {
  const on = new Set(agents.filter((a) => a.enabled).map((a) => a.id));
  const members = g.members.filter((m) => on.has(m.id) && m.id !== g.lead);
  const deputy = g.deputy && g.deputy !== g.lead && members.some((m) => m.id === g.deputy) ? g.deputy : undefined;
  return { ...g, deputy, members: posts(members, deputy) };
}

/** All groups of a project (default first). */
export function projectGroups(p: Project | null | undefined, agents: AgentDef[]): WorkGroup[] {
  return [projectDefault(p, agents), ...(p?.groups ?? []).map((g) => normalize(g, agents))];
}

/** The group a conversation runs under (falls back to the default one when it was deleted). */
export function resolveGroup(p: Project | null | undefined, groupId: string | undefined, agents: AgentDef[]): WorkGroup {
  const g = groupId && groupId !== DEFAULT_GROUP_ID ? p?.groups?.find((x) => x.id === groupId) : undefined;
  return g ? normalize(g, agents) : projectDefault(p, agents);
}

export const leadName = (lead: string, agents: AgentDef[]) => (lead === "claude" ? "Claude" : (agents.find((a) => a.id === lead)?.name ?? lead));
