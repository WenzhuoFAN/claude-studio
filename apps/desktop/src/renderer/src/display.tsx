import { useContext, useEffect, useState, type CSSProperties } from "react";
import STUDIO_ICON from "../../../build/icon.png";
import { APP_NAME } from "../../shared/brand";
import { balanceProvider, providerFor, validProviderLogo } from "../../shared/providers";
import { glmEffort, glmModelLabel, glmPackModel, glmPackPriority, nextGlmChange } from "../../shared/glm";
import type { AgentDef, ApiBalance, AuthInfo, GlmPack, Quota, RunMeta, SubQuota } from "../../shared/types";
import { fmtSec, who, type Activity } from "./derive";
import { WorkspaceIcon } from "./WorkspaceIcon";
import { PresenceContext, presence, type Presence } from "./presence";
import { defaultAgentLogo, providerLogo } from "./AgentLogo";
export { STUDIO_ICON };
export const IS_MAC = /Mac/i.test(navigator.platform || navigator.userAgent);

/** Logo and name: at the top of the sidebar, on a Mac at the top of the dispatch panel because the traffic lights take the place. */
export function Brand() {
  return (
    <>
      <img className="brand-mark" src={STUDIO_ICON} alt="" width={22} height={22} draggable={false} />
      <span className="brand-title">{APP_NAME}</span>
    </>
  );
}
/** CSS variable carrying the agent's colour (borders, rings, accents). */
export const acc = (id: string) => ({ ["--ac" as any]: who(id).color }) as React.CSSProperties;

export const STATUS_TEXT: Record<RunMeta["status"], string> = {
  running: "运行中",
  done: "完成",
  failed: "失败",
  stopped: "已停止",
  interrupted: "已中断",
  waiting: "已挂起",
};

const activityIcons = { cmd: "terminal", tool: "cube", say: "chat", file: "edit", error: "warn" } as const;
/** What a member is doing, in front of the text of its latest step. */
export function ActivityIcon({ kind }: { kind: Activity["kind"] }) {
  return <span className="act-icon"><WorkspaceIcon name={activityIcons[kind]} size={13} /></span>;
}

export function Avatar({ who: id, size = 26 }: { who: string; size?: number }) {
  const info = who(id);
  const custom = info.avatar;
  const brand = custom ? undefined : defaultAgentLogo(id) ?? (validProviderLogo(info.logo) ? info.logo : providerLogo(info.api?.baseUrl, info.agy ? "gemini" : info.brand));
  const src = custom ?? brand;
  const style = { width: size, height: size, ...acc(id) };
  if (!src)
    return (
      <span className={"avatar img letter " + id} title={info.name} style={{ ...style, background: info.color, fontSize: Math.max(10, size * 0.45) }}>
        {info.name.slice(0, 1).toUpperCase()}
      </span>
    );
  return <img className={"avatar img " + id + (brand ? " provider-avatar" : "")} src={src} alt={info.name} title={info.name} style={style} draggable={false} />;
}

export function usePresence(id: string): Presence {
  const context = useContext(PresenceContext);
  const enabled = !context || id === "claude" || context.agents.some(a => a.id === id && a.enabled);
  return context && enabled
    ? presence(id, context.env, context.activity, context.quota, context.auth ?? undefined)
    : { state: "off", tip: who(id).name + "：不可用" };
}

/** Status rings keep their outside size, including in compact dispatch rows. */
export function PresenceAvatar({ who: id, size = 26, presence: explicit }: { who: string; size?: number; presence?: Presence }) {
  const own = usePresence(id);
  const status = explicit ?? own;
  return (
    <span className={"pres " + status.state} data-agent={id} role="img" title={status.tip} aria-label={status.tip}
      style={{ "--presence-size": size + "px" } as CSSProperties}>
      <Avatar who={id} size={size - 4} />
    </span>
  );
}

export function cleanError(e: any) {
  return String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

export function resetLabel(ms: number) {
  if (!ms) return "";
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  const hm = d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return sameDay ? `今天 ${hm}` : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** Match the scheduler's high, medium and low remaining quota thresholds. */
export const quotaColor = (left: number) => (left >= 60 ? "var(--ok)" : left >= 30 ? "var(--warn)" : "var(--deepseek)");
/** Whole percent, cut off so that it never looks like more than there is. */
export const wholePercent = (left: number) => (left > 0 && left < 1 ? "<1" : String(Math.floor(left)));

function QuotaRing({ label, left }: { label: string; left: number }) {
  const style = { "--quota-left": `${left}%`, "--quota-color": quotaColor(left) } as CSSProperties;
  return (
    <span className="qpart">
      <span className="qpart-label" aria-hidden="true">{label}</span>
      <span className="quota-ring" style={style} role="meter" aria-label={label + "剩余额度"}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={left} aria-valuetext={left + "%"}>
        <b>{wholePercent(left)}</b>
      </span>
    </span>
  );
}

// Refresh idle panels at expiry. A resource pack can outlive the maximum timer delay.
export function useQuotaExpiry(next: number) {
  const [tick, refresh] = useState(0);
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const delay = Math.min(2_147_483_647, Math.max(1, next - Date.now() + 1));
    const timer = window.setTimeout(() => refresh(n => n + 1), delay);
    return () => window.clearTimeout(timer);
  }, [next, tick]);
}

/** The periods of a subscription, the weekly one first. One that started again after the reading has no number yet. */
export function usePlan(q: SubQuota | undefined, hint: string) {
  const now = Date.now();
  const periods = [
    { label: "每周", value: q?.weekly },
    { label: q?.short?.windowMins === 10080 ? "每周" : q?.shortLabel || "短周期", value: q?.short },
  ].flatMap(({ label, value }) => {
    if (!value || !Number.isFinite(value.usedPercent)) return [];
    const left = Math.round(Math.max(0, Math.min(100, 100 - value.usedPercent)) * 10) / 10;
    return [{ label, left, reset: value.resetsAt || 0, over: !!value.resetsAt && value.resetsAt <= now }];
  });
  const windows = periods.filter(w => !w.over);
  useQuotaExpiry(Math.min(...windows.map(w => w.reset || Infinity)));
  const tip = windows.length ? [
    ...windows.map(w => w.label + "剩余 " + w.left + "%" + (w.reset ? "，" + resetLabel(w.reset) + " 重置" : "")),
    q?.plan && "套餐 " + q.plan,
    "更新于 " + resetLabel(q!.at),
    q?.failed && "最近一次读取失败：" + q.failed.reason,
    hint,
  ] : [q?.failed?.reason, hint];
  return { periods, windows, tip: tip.filter(Boolean).join("\n"), missing: windows.length ? "" : q?.failed?.label ?? "额度暂无数据" };
}

function SubscriptionQuota({ q, hint }: { q?: SubQuota; hint: string }) {
  const { windows, tip, missing } = usePlan(q, hint);
  if (missing) return <span className="quota muted" title={tip}>{missing}</span>;
  return (
    <span className="quota subscription-quota" title={tip}>
      剩余
      {windows.map(({ label, left }, i) => (
        <QuotaRing key={i} label={label} left={left} />
      ))}
    </span>
  );
}

/** Why there is no amount to show. */
export const balanceMissing = (q?: ApiBalance) =>
  q?.error ? "余额读取失败" : q?.balances.length ? "" : q?.available === false ? "余额不足" : "余额未读取";
export const balanceSpent = (q: ApiBalance) => q.available === false || q.balances.every(b => Number(b.total) <= 0);

function BalanceLine({ q, name, warn = true }: { q?: ApiBalance; name: string; warn?: boolean }) {
  const missing = balanceMissing(q);
  if (!q || missing) return <span className="quota muted" title={q?.error}>{missing}</span>;
  return (
    <span className={warn && balanceSpent(q) ? "quota hot" : "quota"} title={name + " 账户余额，更新于 " + resetLabel(q.at)}>
      余额
      {q.balances.map((b, i) => <b key={i}>{b.total} {b.currency}</b>)}
    </span>
  );
}

const packDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" });
const packTime = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "medium" });
const packCount = new Intl.NumberFormat("en-US");

function groupPacks(packs: GlmPack[]) {
  const groups = new Map<string, { scope: string; unit: GlmPack["unit"]; total: number; items: GlmPack[] }>();
  for (const pack of packs) {
    const { scope, unit } = pack;
    // Unrecognized products may have different eligibility even if the unit is the same.
    const key = scope === "其他专属" ? "other-" + groups.size : scope + "/" + unit;
    const group = groups.get(key) ?? { scope, unit, total: 0, items: [] };
    group.total += pack.remaining;
    group.items.push(pack);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => Number(b.scope === "通用") - Number(a.scope === "通用"));
}

type GlmApi = NonNullable<AgentDef["openai"]>;

/** What the resource packs mean for the model the agent would use now. */
export function useGlmPacks(q: ApiBalance, api: GlmApi, pinned: string | undefined, effort: string | undefined, loading: boolean) {
  const now = Date.now();
  const packs = (q.packs ?? []).filter(p => !p.expiresAt || p.expiresAt > now)
    .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
  useQuotaExpiry(nextGlmChange(q, now));
  const groups = groupPacks(packs);
  const automatic = !pinned && glmPackPriority(api);
  const route = automatic ? glmPackModel(api, q, now) : undefined;
  const model = pinned || route || api.model;
  const level = glmEffort(api.baseUrl, model, effort, q.packCatalog);
  const selected = model?.trim().toLowerCase();
  const waiting = loading && !q.packs && !q.packError;
  return {
    count: packs.length, groups, route, model,
    /** Token packs this model can draw on. */
    usable: groups.filter(g => g.unit === "tokens" && (g.scope === "通用" || g.scope === selected)),
    choice: automatic && !waiting && {
      how: route ? "自动 · " : "默认 · ",
      model: glmModelLabel(model),
      tip: (route ? "专属包从旧到新依次使用，用完后改用默认模型 " + api.model : "没有可用的专属包，使用默认模型 " + api.model)
        + (level ? "\n思考强度 " + level : ""),
    },
    missing: waiting ? "资源包读取中…" : q.packError ? "资源包读取失败" : packs.length ? "" : "无可用资源包",
    waiting,
  };
}

export function GlmPackList({ groups, route }: Pick<ReturnType<typeof useGlmPacks>, "groups" | "route">) {
  return (
    <div className="glm-pack-list" aria-label="智谱资源包">
      {groups.map(({ scope, unit, total, items }, i) => (
        <div key={i}>
          <div className="glm-pack-line">
            <span>{scope.startsWith("glm-") ? glmModelLabel(scope) : scope}{scope === route && unit === "tokens" ? " · 优先" : ""}</span>
            <b>{packCount.format(total)} {unit}</b>
          </div>
          {items.map(({ remaining, expiresAt }, j) => (
            <div key={j} className="glm-pack-line muted">
              <span title={expiresAt ? "北京时间 " + packTime.format(expiresAt) : undefined}>
                {expiresAt ? packDate.format(expiresAt) + " 到期" : "到期时间未知"}
              </span>
              {items.length > 1 && <span>{packCount.format(remaining)} {unit}</span>}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function GlmQuota({ q, api, pinned, effort, loading }: { q: ApiBalance; api: GlmApi; pinned?: string; effort?: string; loading: boolean }) {
  const [open, setOpen] = useState(false);
  const { count, groups, route, model, usable, choice, missing, waiting } = useGlmPacks(q, api, pinned, effort, loading);
  return (
    <>
      <div className="glm-quota" title={"资源包更新于 " + resetLabel(q.packAt ?? q.at)}>
        {choice && <span className={"glm-route" + (route ? " matched" : "")} title={choice.tip}>{choice.how}{choice.model}</span>}
        {usable.map(({ scope, total }) => (
          <span key={scope} className="quota" title={scope === "通用" ? "通用资源包" : model + " 专属资源包"}>
            {scope === "通用" ? "通用" : "本模型专属"} <b>{packCount.format(total)} tokens</b>
          </span>
        ))}
        <div className="glm-funds">
          {!q.at && loading ? <span>余额读取中…</span> : <BalanceLine q={q} name="智谱" warn={!usable.length && !q.packError && !waiting} />}
          {missing ? <span title={q.packError}>{missing}</span> : (
            <button type="button" className="linkbtn" aria-expanded={open} onClick={() => setOpen(!open)}>
              {count} 个资源包 <WorkspaceIcon name="right" size={12} />
            </button>
          )}
        </div>
      </div>
      {open && count > 0 && <GlmPackList groups={groups} route={route} />}
    </>
  );
}

export function DeepseekBalance({ q }: { q?: ApiBalance }) {
  return <BalanceLine q={q} name="DeepSeek" />;
}

/** Where an agent's reading comes from, or why there is none. */
export function quotaOf(id: string, quota: Quota, auth: AuthInfo | null) {
  const agent = who(id);
  if (id === "deepseek") return { kind: "balance", q: quota.deepseek, name: "DeepSeek" } as const;
  if (agent.api) {
    const base = agent.api.baseUrl;
    const none = (text: string) => ({ kind: "none", text }) as const;
    if (providerFor(base)?.group === "local") return none("本地模型");
    if (!balanceProvider(base)) return none("暂不支持查余额");
    if (!agent.api.hasKey) return none("未配置 Key");
    const q = quota.apiBalances?.[id];
    const loading = !!quota.refreshing?.includes(id);
    if (q && (q.packs || q.packError || (loading && balanceProvider(base) === "zhipu"))) return { kind: "glm", q, api: agent.api, loading } as const;
    if (loading && !q) return none("读取中…");
    return { kind: "balance", q, name: agent.name } as const;
  }
  const source = id === "claude" || id === "codex" ? id : agent.agy ? "gemini" : undefined;
  if (!source) return { kind: "none", text: "" } as const;
  const login = auth?.[id]?.state;
  return {
    kind: "plan",
    q: quota[source],
    signedOut: !login || login === "ok" ? "" : login === "missing" ? "未安装" : "未登录",
    hint: source === "claude" ? "由 Claude Code 读取当前账号的订阅额度，不消耗 token" : source === "gemini" ? "可点击刷新手动读取 Antigravity 用量" : "由 Codex 读取当前账号的订阅额度",
  } as const;
}

/** The reading as a line of text, in the overview, an expanded task and the settings. The panel has a card of its own. */
export function AgentQuota({ id, quota, auth, model, effort }: { id: string; quota: Quota; auth: AuthInfo | null; model?: string; effort?: string }) {
  const r = quotaOf(id, quota, auth);
  if (r.kind === "balance") return <BalanceLine q={r.q} name={r.name} />;
  if (r.kind === "glm") return <GlmQuota q={r.q} api={r.api} pinned={model} effort={effort ?? who(id).defaultEffort} loading={r.loading} />;
  if (r.kind === "plan" && !r.signedOut) return <SubscriptionQuota q={r.q} hint={r.hint} />;
  const text = r.kind === "plan" ? r.signedOut : r.text;
  return text ? <span className="quota muted">{text}</span> : null;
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
