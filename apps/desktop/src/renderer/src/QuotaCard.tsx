import { memo, useState, type CSSProperties, type ReactNode } from "react";
import { glmModelLabel } from "../../shared/glm";
import { managedGroup } from "./useCoordination";
import { newGroupId, resolveGroup } from "../../shared/groups";
import type { AgentDef, ApiBalance, AuthInfo, GroupPresets, Quota, RunMeta, RunOptions } from "../../shared/types";
import { fmtTokens, who } from "./derive";
import { balanceMissing, balanceSpent, GlmPackList, PresenceAvatar, quotaColor, quotaOf, resetLabel, useGlmPacks, usePlan, usePresence, wholePercent } from "./display";
import type { DispatchExpansion } from "./dispatchExpansion";
import { WorkspaceIcon } from "./WorkspaceIcon";

type Reading<K> = Extract<ReturnType<typeof quotaOf>, { kind: K }>;
type Periods = ReturnType<typeof usePlan>["periods"];

const tone = (left: number, more?: object) => ({ "--tone": quotaColor(left), ...more }) as CSSProperties;
const figure = (value: ReactNode, label: ReactNode) => <><b>{value}</b><span>{label}</span></>;

/** When a subscription that is running low starts again. One with enough left does not need it. */
function resetNote(windows: Periods) {
  const low = windows.filter(w => w.left < 30 && w.reset).sort((a, b) => a.left - b.left);
  if (!low.length) return "";
  // Every used-up period has to start again before the agent can go on.
  const spent = low.filter(w => w.left <= 0);
  const at = new Date(spent.length ? Math.max(...spent.map(w => w.reset)) : low[0].reset);
  const withinDay = at.getTime() - Date.now() < 86_400_000;
  return (withinDay ? at.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : `${at.getMonth() + 1}/${at.getDate()}`) +
    (spent.length ? " 恢复" : " 重置");
}

/** A portrait inside one ring for each period of the subscription, the weekly one outside. */
function PlanTile({ id, busy, reading: { q, hint, signedOut } }: { id: string; busy: boolean; reading: Reading<"plan"> }) {
  const plan = usePlan(q, hint);
  const missing = signedOut || plan.missing;
  // A period that has just started again keeps its place until the next reading.
  const periods = missing ? [] : plan.periods;
  const rings = periods.length ? periods : [undefined, undefined];
  const windows = missing ? [] : plan.windows;
  const note = resetNote(windows);
  // The portrait turns grey while the agent cannot take on work, be it for its quota or because it is not signed in.
  const own = usePresence(id);
  const status = own.state !== "off" && windows.some(w => w.left <= 0) ? { state: "off", tip: who(id).name + "：额度已用完" } as const : own;
  const tip = [status.state === "off" && status.tip, !signedOut && plan.tip].filter(Boolean).join("\n");
  return (
    <div className="quota-plan" data-member={id} aria-busy={busy} title={tip}>
      <span className="quota-dial">
        <PresenceAvatar who={id} size={rings.length > 1 ? 52 : 64} presence={status} />
        {rings.map((w, i) => {
          const left = w && !w.over ? w.left : 0;
          return <i key={i} className={left ? "quota-arc" : "quota-arc empty"} style={tone(left, { "--left": left })} />;
        })}
      </span>
      <div className="quota-about">
        <b className="quota-name" title={who(id).name}>{who(id).name}</b>
        {missing ? <span className="quota-note">{missing}</span> : (
          <span className="quota-figures">
            {periods.map(({ label, left, over }, i) => over ? <span key={i} className="quota-figure">{figure("–", label)}</span> : (
              <span key={i} className={left <= 0 ? "quota-figure hot" : left < 30 ? "quota-figure low" : "quota-figure"} style={tone(left)} role="meter" aria-label={label + "剩余额度"}
                aria-valuemin={0} aria-valuemax={100} aria-valuenow={left} aria-valuetext={left + "%"}>
                {figure(<>{wholePercent(left)}<small>%</small></>, label)}
              </span>
            ))}
          </span>
        )}
        {note && <span className="quota-note">{note}</span>}
      </div>
    </div>
  );
}

// Amounts are cut off like the percentages. The tooltips have the exact ones.
const cents = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2, roundingMode: "trunc" } as Intl.NumberFormatOptions);
const tokens = (n: number) => fmtTokens(n - (n % (n >= 1_000_000 ? 10_000 : n >= 1000 ? 100 : 1)));

function Money({ balances, hot }: Pick<ApiBalance, "balances"> & { hot: boolean }) {
  const some = balances.filter(b => Number(b.total) !== 0);
  return (some.length ? some : balances.slice(0, 1)).map(({ total, currency }, i) => {
    const amount = Number(total);
    const symbol = currency === "CNY" ? "¥" : currency === "USD" ? "$" : "";
    return (
      <span key={i} className={hot ? "quota-figure hot" : "quota-figure"}>
        <b>{symbol && <small>{symbol}</small>}{Number.isFinite(amount) ? cents.format(amount) : total}{!symbol && <small> {currency}</small>}</b>
      </span>
    );
  });
}

const moneyTip = (name: string, q: ApiBalance) =>
  name + " 账户余额 " + q.balances.map(b => b.total + " " + b.currency).join("、") + "，更新于 " + resetLabel(q.at);

function Account({ id, busy, wide, title, tag, side, children }: {
  id: string; busy: boolean; wide?: boolean; title?: string; tag?: ReactNode; side?: ReactNode; children: ReactNode;
}) {
  return (
    <div className={wide ? "quota-account wide" : "quota-account"} data-member={id} aria-busy={busy}>
      <span className="quota-dial small"><PresenceAvatar who={id} size={34} /></span>
      <div className="quota-text" title={title}>
        <span className="quota-who"><span className="quota-name" title={who(id).name}>{who(id).name}</span>{tag}{side}</span>
        <span className="quota-line">{children}</span>
      </div>
    </div>
  );
}

function MoneyAccount({ id, busy, reading: { q, name } }: { id: string; busy: boolean; reading: Reading<"balance"> }) {
  const missing = balanceMissing(q);
  return (
    <Account id={id} busy={busy} title={!q || missing ? q?.error : moneyTip(name, q)}>
      {!q || missing ? <span className="quota-note">{missing}</span> : <Money balances={q.balances} hot={balanceSpent(q)} />}
    </Account>
  );
}

function PackAccount({ id, busy, model: pinned, effort, reading: { q, api, loading } }: {
  id: string; busy: boolean; model?: string; effort?: string; reading: Reading<"glm">;
}) {
  const [open, setOpen] = useState(false);
  const { count, groups, route, model, usable, choice, missing, waiting } = useGlmPacks(q, api, pinned, effort ?? who(id).defaultEffort, loading);
  const noMoney = !q.at && loading ? "余额读取中…" : balanceMissing(q);
  const now = choice || (!waiting && { how: "", model: glmModelLabel(model), tip: "正在使用的模型" });
  // An empty purse is no news as long as the packs last.
  const money = !noMoney && (!usable.length || !balanceSpent(q));
  const tip = [
    ...usable.map(g => (g.scope === "通用" ? "通用资源包 " : model + " 专属资源包 ") + g.total.toLocaleString("en-US") + " tokens"),
    noMoney ? q.error : moneyTip("智谱", q),
    "资源包更新于 " + resetLabel(q.packAt ?? q.at),
  ].filter(Boolean).join("\n");
  return (
    <>
      <Account id={id} busy={busy} wide title={tip} tag={now && <span className="quota-model" title={now.tip}><span className="extra">{now.how}</span>{now.model}</span>}
        side={missing ? undefined : (
          <button type="button" className="linkbtn quota-packs" aria-expanded={open} onClick={() => setOpen(!open)}>
            {count} 个资源包<WorkspaceIcon name="right" size={12} />
          </button>
        )}>
        {[...usable].reverse().map(({ scope, total }) => (
          <span key={scope} className="quota-figure">{figure(tokens(total), <>{scope === "通用" ? "通用" : "专属"}<span className="extra"> tokens</span></>)}</span>
        ))}
        {money && <Money balances={q.balances} hot={!usable.length && !q.packError && !waiting && balanceSpent(q)} />}
        {noMoney && <span className="quota-note" title={q.error}>{noMoney}</span>}
        {missing && <span className="quota-note" title={q.packError}>{missing}</span>}
      </Account>
      {open && count > 0 && <GlmPackList groups={groups} route={route} />}
    </>
  );
}

const PREVIEW = 6;

/** What is left on the account of each member of the group. */
export const QuotaCard = memo(function QuotaCard({ agents, agentModels, presets, meta, running, quota, auth, expansion }: {
  agents: AgentDef[];
  agentModels?: RunOptions["agentModels"];
  presets: GroupPresets | null;
  meta: RunMeta | null;
  running: boolean;
  quota: Quota;
  auth: AuthInfo | null;
  expansion: DispatchExpansion;
}) {
  const selected = meta ? meta.options?.groupId : newGroupId(presets);
  const group = meta?.managedLead ? managedGroup(agents, meta.managedLead, meta.coordinator) : resolveGroup(presets, selected, agents);
  const lead = running && meta?.turnLead ? meta.turnLead : group.lead;
  const ids = [...new Set([lead, group.lead, ...group.members.map(m => m.id)])];
  const { expanded, setExpanded } = expansion;
  const open = expanded.quota !== false;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The rings fill up when the user opens the card, not with every change of conversation.
  const [fill, setFill] = useState(false);
  // Background readings update the numbers quietly. Only a refresh the user asked for shows its progress.
  const reading = (id: string) => busy && !!quota.refreshing?.includes(who(id).agy ? "gemini" : id);
  const pending = ids.filter(reading);
  const refresh = async () => {
    setBusy(true);
    setError("");
    try {
      await window.mao.refreshQuota(ids.filter(id => !reading(id)));
    } catch {
      setError("刷新失败，请稍后重试");
    } finally {
      setBusy(false);
    }
  };
  const members = ids.map(id => ({ id, busy: reading(id), reading: quotaOf(id, quota, auth) }));
  const shown = [...members.filter(m => m.reading.kind === "plan"), ...members.filter(m => m.reading.kind !== "plan")]
    .slice(0, expanded.allQuotas ? undefined : PREVIEW);
  const plans = shown.flatMap(({ reading, ...m }) => (reading.kind === "plan" ? <PlanTile key={m.id} {...m} reading={reading} /> : []));
  const accounts = shown.flatMap(({ reading, ...m }) => {
    if (reading.kind === "plan") return [];
    if (reading.kind === "balance") return <MoneyAccount key={m.id} {...m} reading={reading} />;
    if (reading.kind === "glm") return <PackAccount key={m.id} {...m} {...agentModels?.[m.id]} reading={reading} />;
    return <Account key={m.id} {...m}><span className="quota-note">{reading.text || "暂无额度信息"}</span></Account>;
  });
  return (
    <section className="card group-quota" aria-label="剩余额度与余额">
      <div className="quota-head">
        <button className="quota-toggle" aria-expanded={open} onClick={() => { setExpanded("quota", !open); setFill(true); }}>
          <b>剩余额度</b>
          <WorkspaceIcon name="right" size={14} />
        </button>
        {open && (
          <button className="quota-refresh" disabled={busy && !pending.length} onClick={refresh} aria-label="刷新额度和余额"
            title="手动读取工作组的订阅额度、API 余额和智谱资源包，包含已关闭后台读取的 Gemini">
            <WorkspaceIcon name="refresh" size={13} />{pending.length ? "刷新中 " + pending.length : busy ? "刷新中…" : "刷新"}
          </button>
        )}
      </div>
      {open && (
        <div className={fill ? "quota-list fill" : "quota-list"}>
          {plans.length > 0 && <div className="quota-plans">{plans}</div>}
          {accounts.length > 0 && <div className="quota-accounts">{accounts}</div>}
          {ids.length > PREVIEW && (
            <button className="linkbtn quota-more" aria-expanded={!!expanded.allQuotas} onClick={() => setExpanded("allQuotas", !expanded.allQuotas)}>
              {expanded.allQuotas ? "收起更多成员" : "查看其余 " + (ids.length - PREVIEW) + " 位成员"}
            </button>
          )}
          {error && <div role="alert" className="bad-text">{error}</div>}
        </div>
      )}
    </section>
  );
});
