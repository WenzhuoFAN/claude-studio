import { useEffect, useState } from "react";
import type { Quota, RunMeta, SubQuota } from "../../shared/types";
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

/** "周 14% · 5 小时 88%" with reset times in the tooltip. */
export function QuotaLine({ q, compact }: { q?: SubQuota; compact?: boolean }) {
  if (!q || (!q.weekly && !q.short)) return <span className="quota muted">额度：订阅（暂无数据）</span>;
  const cls = (p?: number) => (p === undefined ? "" : p >= 90 ? "hot" : p >= 70 ? "warm" : "");
  const tip = [
    q.weekly ? `每周额度已用 ${q.weekly.usedPercent}%${q.weekly.resetsAt ? `，${resetLabel(q.weekly.resetsAt)} 重置` : ""}` : "",
    q.short ? `${q.shortLabel}额度已用 ${q.short.usedPercent}%${q.short.resetsAt ? `，${resetLabel(q.short.resetsAt)} 重置` : ""}` : "",
    q.plan ? `套餐：${q.plan}` : "",
    `更新于 ${resetLabel(q.at)}`,
  ]
    .filter(Boolean)
    .join("\n");
  return (
    <span className="quota" title={tip}>
      {q.weekly && (
        <span className={"qpart " + cls(q.weekly.usedPercent)}>
          周 <b>{q.weekly.usedPercent}%</b>
        </span>
      )}
      {q.short && (
        <span className={"qpart " + cls(q.short.usedPercent)}>
          {compact ? q.shortLabel.replace(" 小时", "h") : q.shortLabel} <b>{q.short.usedPercent}%</b>
        </span>
      )}
      {!compact && q.weekly && q.weekly.resetsAt > 0 && <span className="qreset">周额度 {resetLabel(q.weekly.resetsAt)} 重置</span>}
    </span>
  );
}

export function DeepseekBalance({ q }: { q?: Quota["deepseek"] }) {
  if (!q) return <span className="quota muted">余额：未读取</span>;
  if (q.error && !q.balances.length)
    return (
      <span className="quota muted" title={q.error}>
        余额读取失败
      </span>
    );
  return (
    <span className="quota" title={`DeepSeek 账户余额（官方 /user/balance），更新于 ${resetLabel(q.at)}${q.error ? `\n上次刷新失败：${q.error}` : ""}`}>
      余额 <b>{q.balances.map((b) => `${b.total} ${b.currency}`).join(" / ") || "—"}</b>
    </span>
  );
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
