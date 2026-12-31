import { createContext } from "react";
import type { Activity, AgentDef, AuthInfo, EnvStatus, Quota } from "../../shared/types";
import { who } from "./derive";

export type Presence = { state: "off" | "on" | "busy"; tip: string };
export const PresenceContext = createContext<{ env: EnvStatus | null; activity: Activity; quota: Quota; auth: AuthInfo | null; agents: AgentDef[] } | null>(null);

/** Presence of an agent: off (not available) / on (available) / busy (working in some run). */
function quotaTip(w: string, q: Quota): string {
  // Subscription windows are shown together in the dispatch panel.
  if (w !== "deepseek") return "";
  const d = q.deepseek;
  return d?.balances.length ? `\n余额：${d.balances.map((b) => `${b.total} ${b.currency}`).join(" / ")}` : "\n余额：未读取";
}

export function presence(w: string, env: EnvStatus | null, act: Activity, q: Quota, auth?: AuthInfo): { state: "off" | "on" | "busy"; tip: string } {
  const a = w === "deepseek" ? undefined : auth?.[w];
  // (registry agents with a login command share the same auth mechanism)
  if (env && a && a.state !== "ok") {
    const why = a.state === "timeout" ? "登录等待超时" : a.state === "cancelled" ? "已取消登录" : (a.reason ?? "需要登录");
    return { state: "off", tip: `${who(w).name}：需要登录（${why}）` };
  }
  const r = presenceBase(w, env, act);
  return { ...r, tip: r.tip + (env ? quotaTip(w, q) : "") };
}

function presenceBase(w: string, env: EnvStatus | null, act: Activity): { state: "off" | "on" | "busy"; tip: string } {
  if (!env) return { state: "off", tip: `${who(w).name}：检测中…` };
  let ok: boolean;
  let why = "";
  if (w === "claude") {
    ok = !!env.claude;
    why = ok ? (env.bridgeBuilt ? "Bridge 已就绪" : "⚠ Bridge 未编译，无法委派") : "未安装或没有找到";
  } else if (w !== "deepseek" && w !== "codex") {
    why = env.agents?.[w] ?? "";
    ok = !why;
  } else if (w === "codex") {
    ok = !!env.codex;
    why = ok ? "" : "未安装或没有找到";
  } else {
    const lost = env.deepseekHarness && !env.dsh;
    ok = !lost && env.deepseekKey;
    why = lost ? "没有找到 DeepSeek Harness" : ok ? "" : "缺少 API Key";
  }
  const n = act[w] ?? 0;
  if (!ok) return { state: "off", tip: `${who(w).name}：不可用（${why}）` };
  if (n > 0) return { state: "busy", tip: `${who(w).name}：工作中（${n} ${w === "claude" ? "个对话" : "个委派"}）${why ? " · " + why : ""}` };
  return { state: "on", tip: `${who(w).name}：在线，空闲${why ? " · " + why : ""}` };
}
