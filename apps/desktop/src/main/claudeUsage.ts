import { askClaude } from "./claudeModels";
import type { QuotaWindow, SubQuota } from "../shared/types";

type ClaudeAnswer = { usage: SubQuota; failed?: undefined } | { usage?: undefined; failed: SubQuota["failed"] };

/** The answer to `get_usage`: the data behind Claude Code's /usage. Percentages are 0–100, unlike in `rate_limit_event`. */
export function parseClaudeUsage(stdout: string): ClaudeAnswer {
  for (const line of stdout.split("\n")) {
    let reply;
    try { reply = JSON.parse(line)?.response; } catch { continue; }
    if (reply?.request_id !== "get_usage") continue;
    if (reply.subtype !== "success") return { failed: { label: "额度暂无数据", reason: "这个版本的 Claude Code 只在对话运行时上报额度，更新后可随时读取" } };
    const { rate_limits: limits, rate_limits_available: hasPlan, subscription_type: plan } = reply.response ?? {};
    if (!hasPlan) return { failed: { label: "暂无额度信息", reason: "Claude Code 现在的登录方式查不到订阅额度，例如使用 API Key 时" } };
    if (!limits) return { failed: { label: "额度读取失败", reason: "暂时连不上 Claude 的额度服务" } };
    const win = (w: any): QuotaWindow | undefined => {
      if (!Number.isFinite(w?.utilization)) return undefined;
      // The precise number can read just under 100 for a limit that is used up.
      const used = w.utilization < 100 && Number.isFinite(w.utilization_precise) ? w.utilization_precise : w.utilization;
      return { usedPercent: Math.max(0, Math.round(used * 10) / 10), resetsAt: Date.parse(w.resets_at) || 0 };
    };
    const short = win(limits.five_hour), weekly = win(limits.seven_day);
    if (!short && !weekly) return { failed: { label: "暂无额度信息", reason: "这个 Claude 账号没有 5 小时或每周额度" } };
    return { usage: { short, weekly, shortLabel: "5 小时", plan: typeof plan === "string" ? plan : undefined, at: Date.now() } };
  }
  return { failed: { label: "额度读取失败", reason: "Claude Code 没有回应" } };
}

/** Ask for the plan's limits. No message is sent, so it costs no tokens. */
export const claudeUsage = async (exe: string) =>
  parseClaudeUsage(await askClaude(exe, { subtype: "initialize" }, { subtype: "get_usage", skip_behaviors: true }));
