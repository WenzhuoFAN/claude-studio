import { useEffect, useMemo, useState } from "react";
import { deliveryLabels, type DeliveryKind, type DeliveryReport } from "../../../../../packages/bridge/src/ranking";
import type { Project } from "../../shared/types";
import { Avatar, cleanError } from "./display";
import { fmtSec, fmtTokens, who } from "./derive";
import { WorkspaceIcon } from "./WorkspaceIcon";
import "./efficiency.css";

const api = window.mao;
const integer = (n: number) => Math.round(n).toLocaleString("zh-CN");
const rate = (n?: number) => n === undefined ? "—" : (n * 100).toFixed(1).replace(/\.0$/, "") + "%";
type ProjectUsage = DeliveryReport["projects"][number];

function BudgetRow({ usage: p, name, refresh }: { usage: ProjectUsage; name: string; refresh: () => void }) {
  const [draft, setDraft] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ratio = p.budget ? p.lifetimeTokens / p.budget : undefined;
  const cost = (p.unknownCalls ? "≥ " : "") + integer(p.lifetimeTokens);
  const save = async () => {
    if (busy || draft === undefined) return;
    if (!/^\d+$/.test(draft) || !Number.isSafeInteger(Number(draft))) { setError("请填写非负整数"); return; }
    setBusy(true);
    try {
      await api.setProjectBudget(p.id, Number(draft));
      setDraft(undefined);
      refresh();
    } catch (e) { setError(cleanError(e)); }
    finally { setBusy(false); }
  };
  return <article className="budget-row" data-level={ratio === undefined ? "unset" : ratio >= 1 ? "over" : ratio >= 0.8 ? "near" : "ok"}>
    <header>
      <WorkspaceIcon name="folder" size={16} /><b title={name}>{name}</b>
      {draft === undefined && <button className="budget-edit" onClick={() => { setError(""); setDraft(String(p.budget ?? "")); }}>
        {p.budget ? "调整预算" : "设置预算"}<WorkspaceIcon name="edit" size={13} />
      </button>}
    </header>
    {draft !== undefined ? <form className="budget-form" onSubmit={e => { e.preventDefault(); void save(); }}>
      <input aria-label={name + " 预算"} inputMode="numeric" autoFocus value={draft} placeholder="Token 数，填 0 清除"
        onChange={e => setDraft(e.target.value)} onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); setDraft(undefined); } }} />
      <button className="btn small primary" disabled={busy}>保存</button>
      <button className="btn small" type="button" onClick={() => setDraft(undefined)}>取消</button>
    </form> : <>
      <div className="budget-values"><span><b>{cost}</b> {p.budget ? "/ " + integer(p.budget) : "Tokens"}</span>
        <strong>{ratio === undefined ? "未设置" : (ratio > 1 ? "超出 " + rate(ratio - 1) : rate(ratio))}</strong>
      </div>
      <div className="usage-meter"><i style={{ width: rate(Math.min(ratio ?? 0, 1)) }} /></div>
    </>}
    {error && draft !== undefined && <span role="alert">{error}</span>}
    <small>筛选范围内的委派用量 {p.missing ? "≥ " : ""}{integer(p.tokens)}{p.unknownCalls ? " · " + p.unknownCalls + " 次用量不完整" : ""}</small>
  </article>;
}

const metrics = { firstPassRate: "首次通过率", averageReworks: "平均返工次数", averageSeconds: "平均耗时", tokensPerPass: "每项通过用量" };
type Metric = keyof typeof metrics;
function Leaderboard({ data }: { data: DeliveryReport }) {
  const [sort, setSort] = useState<Metric>("firstPassRate");
  const [asc, setAsc] = useState(false);
  const rows = useMemo(() => data.agents.slice().sort((a, b) => {
    const x = a[sort], y = b[sort];
    return x === undefined ? Number(y !== undefined) : y === undefined ? -1 : (asc ? x - y : y - x);
  }), [sort, asc, data]);
  return <section className="efficiency-board">
    <header><h2>智能体能力排行榜</h2><span>共 {rows.length} 位 · 用量单位为 Token</span></header>
    {rows.length ? <div className="leader-scroll">
      <table aria-label="智能体能力排行榜">
        <thead><tr><th>智能体</th>{(Object.keys(metrics) as Metric[]).map(key => <th key={key}
          aria-sort={key === sort ? asc ? "ascending" : "descending" : "none"}>
          <button onClick={() => { setAsc(sort === key ? !asc : key !== "firstPassRate"); setSort(key); }}>
            {metrics[key]}{key === sort && <span>{asc ? " ↑" : " ↓"}</span>}
          </button></th>)}</tr></thead>
        <tbody>{rows.map((a, i) => <tr key={a.who}>
          <th scope="row"><div className="agent-rank"><span>{i + 1}</span><Avatar who={a.who} size={29} />
            <b title={who(a.who).name}>{who(a.who).name}</b></div></th>
          <td title={"首次通过 " + a.first + " 项，已判定 " + a.samples + " 项"}>
            <div className="first-pass"><span>{a.first}/{a.samples}</span>
              <div className="usage-meter"><i style={{ width: rate(a.firstPassRate ?? 0) }} /></div>
              <b>{rate(a.firstPassRate)}</b>
            </div>
          </td>
          <td>{a.averageReworks.toFixed(2)} <small>次</small></td>
          <td>{a.averageSeconds === undefined ? "—" : fmtSec(a.averageSeconds)}</td>
          <td title={"有完整用量的通过任务 " + a.measured + " / " + a.passed}>
            {a.tokensPerPass === undefined ? "—" : integer(a.tokensPerPass)}
          </td>
        </tr>)}</tbody>
      </table>
    </div> : <p className="efficiency-empty">当前范围没有可统计的派工记录。可切换项目、任务类型或时间范围。</p>}
    <p>首次通过率仅统计已有判断的交付。返工归入首派成员，耗时按实际执行时间累计，每项通过用量仅统计用量完整的通过任务。</p>
  </section>;
}

export function EfficiencyView({ projects, close }: { projects: Project[]; close: () => void }) {
  const [days, setDays] = useState(30);
  const [projectId, setProjectId] = useState("");
  const [category, setCategory] = useState<DeliveryKind | "">("");
  const [data, setData] = useState<DeliveryReport>();
  const [enabled, setEnabled] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState("");
  const [prefError, setPrefError] = useState("");
  const refresh = () => setVersion(v => v + 1);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.isComposing && !document.querySelector(".settings-page:not([hidden])")) close(); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [close]);
  useEffect(() => {
    let live = true;
    api.getSettings().then(s => { if (live) setEnabled(s.deliveryRanking !== false); }).catch(e => setPrefError(cleanError(e)));
    let timer: number | undefined;
    const later = () => { timer ??= window.setTimeout(() => { timer = undefined; refresh(); }, 600); };
    const off = api.onActionsChanged?.(later);
    window.addEventListener("focus", later);
    return () => { live = false; off?.(); window.clearTimeout(timer); window.removeEventListener("focus", later); };
  }, []);
  useEffect(() => {
    let live = true;
    setError("");
    api.efficiency({ projectId: projectId || undefined, category: category || undefined,
      since: days ? Date.now() - days * 86400_000 : undefined })
      .then(r => { if (live) setData(r); })
      .catch(e => { if (live) { setData(undefined); setError(cleanError(e)); } });
    return () => { live = false; };
  }, [days, category, projectId, version, projects]);
  const toggle = async () => {
    setSaving(true);
    setPrefError("");
    try { setEnabled((await api.saveSettings({ deliveryRanking: !enabled })).deliveryRanking !== false); }
    catch (e) { setPrefError(cleanError(e)); }
    finally { setSaving(false); }
  };
  const names = new Map(projects.map(p => [p.id, p.name]));
  const total = data?.projects.reduce((n, p) => n + p.tokens, 0) ?? 0;
  const samples = data?.agents.reduce((n, a) => n + a.samples, 0) ?? 0;
  const first = data?.agents.reduce((n, a) => n + a.first, 0) ?? 0;
  return <main className="action-center efficiency-view" aria-label="智能体效率与预算分析">
    <div className="action-content">
      <header className="action-heading">
        <div><h1>智能体效率与预算分析</h1><p>按首次派工时间统计，记录保存在本机。</p></div>
        <button className="action-back" onClick={close}><WorkspaceIcon name="back" size={16} />返回对话 <kbd>Esc</kbd></button>
      </header>
      <div className="action-toolbar">
        <label><WorkspaceIcon name="elapsed" size={16} /><select aria-label="时间范围" value={days} onChange={e => setDays(Number(e.target.value))}>
          {[7, 30, 90, 0].map(n => <option key={n} value={n}>{n ? "近 " + n + " 天" : "全部记录"}</option>)}
        </select></label>
        <label><WorkspaceIcon name="folder" size={16} /><select aria-label="分析项目" value={projectId} onChange={e => setProjectId(e.target.value)}>
          <option value="">全部项目</option>{projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select></label>
        <label><WorkspaceIcon name="sorter" size={16} /><select aria-label="任务类型" value={category} onChange={e => setCategory(e.target.value as DeliveryKind | "")}>
          <option value="">全部任务类型</option>{Object.entries(deliveryLabels).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select></label>
        <button className="delivery-toggle" role="switch" aria-checked={!!enabled} disabled={saving || enabled === undefined}
          title="新一轮派工时，用同类任务的真实交付表现调整候选排序，样本不足时使用默认权重" onClick={toggle}>
          按交付表现选人<i />
        </button>
      </div>
      {prefError && <p role="alert">{prefError}</p>}
      {error ? <p role="alert">{error} <button className="btn small" onClick={refresh}>重试</button></p> :
        !data ? <p>读取本地记录中…</p> : <>
          <dl className="efficiency-summary">
            <div><dt>派工任务</dt><dd>{integer(data.agents.reduce((n, a) => n + a.tasks, 0))}</dd></div>
            <div><dt>最终通过</dt><dd>{integer(data.agents.reduce((n, a) => n + a.passed, 0))}</dd></div>
            <div><dt>首次通过率</dt><dd>{rate(samples ? first / samples : undefined)}</dd></div>
            <div><dt>委派用量 · Token</dt><dd title={integer(total)}>{data.projects.some(p => p.missing) ? "≥ " : ""}{fmtTokens(total)}</dd></div>
          </dl>
          <Leaderboard data={data} />
          {data.projects.some(p => p.limited) && <p className="limited-history">项目派工记录达到保存上限，排行使用每个项目最近 1,024 条记录。</p>}
          <section className="budget-section">
            <header><h2>项目用量与预算</h2><span>累计 Token · 含组长和成员</span></header>
            <div className="budget-grid">{data.projects.map(p => <BudgetRow key={p.id} name={names.get(p.id) ?? p.id} usage={p} refresh={refresh} />)}</div>
            <p>预算按项目累计，不受时间和类型筛选影响。达到预算时仅提示。用量上报不完整时显示已知下限。</p>
          </section>
        </>}
    </div>
  </main>;
}
