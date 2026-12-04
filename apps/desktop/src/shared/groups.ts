// 工作组: who leads a conversation and whom it may delegate to. The default group is the app's usual
// setup (Claude leads, Codex implements, everyone else keeps their role); projects can add their own.
import type { AgentDef } from "../../../../packages/bridge/src/registry";
import type { Project, WorkGroup } from "./types";

export const DEFAULT_GROUP_ID = "default";

/** Agents that can lead: Claude, Codex, or a Gemini agent that runs Antigravity CLI. */
export const isAgyAgent = (a: AgentDef) => a.type === "cli" && /(^|[\\/])agy(\.exe)?$/i.test(a.cli?.exe ?? "");
export function leadChoices(agents: AgentDef[]): { id: string; name: string }[] {
  return [
    { id: "claude", name: "Claude" },
    ...agents.filter((a) => a.enabled && (a.builtin === "codex" || isAgyAgent(a))).map((a) => ({ id: a.id, name: a.name })),
  ];
}

const DEFAULT_ROLE: Record<string, string> = { codex: "实现", deepseek: "测试 / 文档" };

/** The default group: Claude leads; Codex = 实现; the rest keep their registry roles. */
export function defaultGroup(agents: AgentDef[]): WorkGroup {
  return {
    id: DEFAULT_GROUP_ID,
    name: "默认",
    lead: "claude",
    members: agents.filter((a) => a.enabled).map((a) => ({ id: a.id, role: DEFAULT_ROLE[a.id] ?? (a.id === "gemini" ? "审查 / 长上下文" : a.role || "通用") })),
  };
}

/** The default group in this project's member order (who takes over first). */
function projectDefault(p: Project | null | undefined, agents: AgentDef[]): WorkGroup {
  const g = defaultGroup(agents);
  const order = p?.memberOrder ?? [];
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length + g.members.findIndex((m) => m.id === id));
  return { ...g, members: [...g.members].sort((a, b) => rank(a.id) - rank(b.id)) };
}

/** All groups of a project (default first). */
export function projectGroups(p: Project | null | undefined, agents: AgentDef[]): WorkGroup[] {
  return [projectDefault(p, agents), ...(p?.groups ?? [])];
}

/** The group a conversation runs under (falls back to the default one when it was deleted). */
export function resolveGroup(p: Project | null | undefined, groupId: string | undefined, agents: AgentDef[]): WorkGroup {
  const g = groupId && groupId !== DEFAULT_GROUP_ID ? p?.groups?.find((x) => x.id === groupId) : undefined;
  if (!g) return projectDefault(p, agents);
  // members that were removed or switched off since are left out
  const on = new Set(agents.filter((a) => a.enabled).map((a) => a.id));
  return { ...g, members: g.members.filter((m) => on.has(m.id) && m.id !== g.lead) };
}

export const leadName = (lead: string, agents: AgentDef[]) => (lead === "claude" ? "Claude" : (agents.find((a) => a.id === lead)?.name ?? lead));
