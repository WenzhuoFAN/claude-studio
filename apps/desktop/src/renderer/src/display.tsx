import { useEffect, useState, type CSSProperties } from "react";
import { balanceProvider, providerFor } from "../../shared/providers";
import type { ApiBalance, AuthInfo, Quota, RunMeta, SubQuota } from "../../shared/types";
import { fmtSec, who } from "./derive";
import claudeAvatar from "./assets/avatars/claude.png";
import codexAvatar from "./assets/avatars/codex.png";
import deepseekAvatar from "./assets/avatars/deepseek.png";
import geminiAvatar from "./assets/avatars/gemini.png";

export const BUILTIN_AVATARS: Record<string, string> = { claude: claudeAvatar, codex: codexAvatar, deepseek: deepseekAvatar, gemini: geminiAvatar };
/** CSS variable carrying the agent's colour (borders, rings, accents). */
export const acc = (id: string) => ({ ["--ac" as any]: who(id).color }) as React.CSSProperties;

export const STATUS_TEXT: Record<RunMeta["status"], string> = {
  running: "运行中",
  done: "完成",
  failed: "失败",
  stopped: "已停止",
  interrupted: "已中断",
};

export function Avatar({ who: id, size = 26 }: { who: string; size?: number }) {
  const info = who(id);
  const src = id === "claude" ? claudeAvatar : (info.avatar ?? BUILTIN_AVATARS[id]);
  const style = { width: size, height: size, ...acc(id) };
  if (!src)
    return (
      <span className={"avatar img letter " + id} title={info.name} style={{ ...style, background: info.color, fontSize: Math.max(10, size * 0.45) }}>
        {info.name.slice(0, 1).toUpperCase()}
      </span>
    );
  return <img className={"avatar img " + id} src={src} alt={info.name} title={info.name} style={style} draggable={false} />;
}

export function cleanError(e: any) {
  return String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

function resetLabel(ms: number) {
  if (!ms) return "";
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  const hm = d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return sameDay ? `今天 ${hm}` : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

function QuotaRing({ label, left }: { label: string; left: number }) {
  // Match the scheduler's high, medium and low remaining quota thresholds.
  const color = left >= 60 ? "var(--ok)" : left >= 30 ? "var(--warn)" : "var(--deepseek)";
  const style = { "--quota-left": `${left}%`, "--quota-color": color } as CSSProperties;
  return (
    <span className="qpart">
      <span className="qpart-label" aria-hidden="true">{label}</span>
      <span className="quota-ring" style={style} role="meter" aria-label={label + "剩余额度"}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={left} aria-valuetext={left + "%"}>
        <b>{left}</b>
      </span>
    </span>
  );
}

function SubscriptionQuota({ q, compact, hint }: { q?: SubQuota; compact: boolean; hint: string }) {
  // Re-evaluate exactly when a displayed window expires, even when no agent is running.
  const [, tick] = useState(0);
  const now = Date.now();
  const windows = [
    { label: q?.short?.windowMins === 10080 ? "每周" : q?.shortLabel || "短周期", value: q?.short },
    { label: "每周", value: q?.weekly },
  ].flatMap(({ label, value }) => {
    if (!value || !Number.isFinite(value.usedPercent) || (value.resetsAt && value.resetsAt <= now)) return [];
    const left = Math.round(Math.max(0, Math.min(100, 100 - value.usedPercent)) * 10) / 10;
    return [{ label, left, reset: value.resetsAt }];
  });
  const next = Math.min(...windows.map(w => w.reset || Infinity));
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => tick(n => n + 1), Math.max(1, next - Date.now() + 1));
    return () => window.clearTimeout(timer);
  }, [next]);
  if (!q || !windows.length) return <span className="quota muted" title={hint}>额度暂无数据</span>;
  const tip = [
    ...windows.map(w => w.label + "剩余 " + w.left + "%" + (w.reset ? "，" + resetLabel(w.reset) + " 重置" : "")),
    q.plan && "套餐 " + q.plan,
    "更新于 " + resetLabel(q.at),
    hint,
  ].filter(Boolean).join("\n");
  return (
    <span className="quota subscription-quota" title={tip}>
      {!compact && "剩余"}
      {windows.map(({ label, left }, i) => (
        <QuotaRing key={i} label={label} left={left} />
      ))}
    </span>
  );
}

function BalanceLine({ q, name }: { q?: ApiBalance; name: string }) {
  if (q?.error) return <span className="quota muted" title={q.error}>余额读取失败</span>;
  if (!q?.balances.length) return <span className="quota muted">{q?.available === false ? "余额不足" : "余额未读取"}</span>;
  const exhausted = q.available === false || q.balances.every(b => Number(b.total) <= 0);
  return (
    <span className={exhausted ? "quota hot" : "quota"} title={name + " 账户余额，更新于 " + resetLabel(q.at)}>
      余额
      {q.balances.map((b, i) => <b key={i}>{b.total} {b.currency}</b>)}
    </span>
  );
}

export function DeepseekBalance({ q }: { q?: ApiBalance }) {
  return <BalanceLine q={q} name="DeepSeek" />;
}

/** The same account reading in the roster, overview and expanded task. */
export function AgentQuota({ id, quota, auth, compact = false }: { id: string; quota: Quota; auth: AuthInfo | null; compact?: boolean }) {
  const agent = who(id);
  if (id === "deepseek") return <DeepseekBalance q={quota.deepseek} />;
  if (agent.api) {
    const base = agent.api?.baseUrl;
    if (providerFor(base)?.group === "local") return <span className="quota muted">本地模型</span>;
    if (!balanceProvider(base)) return <span className="quota muted">暂不支持查余额</span>;
    if (!agent.api?.hasKey) return <span className="quota muted">未配置 Key</span>;
    return <BalanceLine q={quota.apiBalances?.[id]} name={agent.name} />;
  }
  const source = id === "claude" || id === "codex" ? id : agent.agy ? "gemini" : undefined;
  if (!source) return compact ? <span className="quota muted">暂无额度信息</span> : null;
  const login = auth?.[id]?.state;
  if (login && login !== "ok") return <span className="quota muted">{login === "missing" ? "未安装" : "未登录"}</span>;
  const hint = source === "claude" ? "Claude 在对话运行时上报额度" : source === "gemini" ? "可点击刷新手动读取 Antigravity 用量" : "由 Codex 读取当前账号的订阅额度";
  return <SubscriptionQuota q={quota[source]} compact={compact} hint={hint} />;
}

// All visible, running times share one interval. Only the labels subscribe,
// so a tick never reconciles the conversation or the full list of tasks.
const clocks = new Set<(time: number) => void>();
let timer: number | undefined;
export function Ticking({ since, active = true, offset = 0 }: { since: number | number[]; active?: boolean; offset?: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    clocks.add(setNow);
    if (clocks.size === 1)
      timer = window.setInterval(() => {
        const time = Date.now();
        for (const tick of clocks) tick(time);
      }, 1000);
    return () => {
      clocks.delete(setNow);
      if (!clocks.size) window.clearInterval(timer);
    };
  }, [active]);
  const elapsed = (start: number) => Math.max(0, now - start) / 1000;
  return <>{fmtSec(Array.isArray(since) ? since.reduce((sum, start) => sum + elapsed(start), offset) : offset + elapsed(since))}</>;
}
