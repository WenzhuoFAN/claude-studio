import { useEffect, useMemo, useState } from "react";
import { actionLabels, filterActions, type ActionCommand, type ActionItem, type ActionKind, type ActionFilter, type ActionResult } from "../../shared/actions";
import type { Project } from "../../shared/types";
import { cleanError } from "./display";
import { waitReasonText } from "./derive";
import { affectedTasks } from "../../shared/actions";
import { ResumeControls } from "./QuotaResume";
import { WorkspaceIcon } from "./WorkspaceIcon";
import "./actions.css";

const api = window.mao;
const kinds = Object.keys(actionLabels) as ActionKind[];

export function useActions(projects: Project[], account: string) {
  const [items, setItems] = useState<ActionItem[]>([]);
  const [error, setError] = useState("");
  useEffect(() => { setItems([]); setError(""); }, [account]);
  useEffect(() => {
    let disposed = false, pending = false, busy = false;
    let timer: number | undefined;
    const refresh = async () => {
      if (disposed) return;
      if (busy) { pending = true; return; }
      busy = true;
      try {
        const next = await api.listActions?.();
        if (!disposed) {
          setItems(next ?? []);
          setError("");
        }
      } catch (e) {
        if (!disposed) setError(cleanError(e));
      } finally {
        busy = false;
        if (!disposed && pending) { pending = false; void refresh(); }
      }
    };
    const changed = () => {
      if (timer === undefined) timer = window.setTimeout(() => { timer = undefined; void refresh(); }, 80);
    };
    const off = api.onActionsChanged?.(changed);
    void refresh();
    window.addEventListener("focus", changed);
    return () => {
      disposed = true;
      off?.();
      window.clearTimeout(timer);
      window.removeEventListener("focus", changed);
    };
  }, [projects, account]);
  return { items, error };
}

function duration(ms: number) {
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return "不足 1 分钟";
  if (mins < 60) return mins + " 分钟";
  if (mins < 1440) return Math.floor(mins / 60) + " 小时" + (mins % 60 ? " " + mins % 60 + " 分钟" : "");
  return Math.floor(mins / 1440) + " 天 " + Math.floor((mins % 1440) / 60) + " 小时";
}

type Jump = (item: ActionItem) => void;

function ActionCard({ item, project, jump, now }: { item: ActionItem; project: string; jump: Jump; now: number }) {
  const [busy, setBusy] = useState(false);
  const [abandoning, setAbandoning] = useState(false);
  const [warning, setWarning] = useState<ActionResult>();
  const [error, setError] = useState("");
  const { kind, runId, key, taskId, blocked } = item;
  const act = async (command: ActionCommand | "cancel") => {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      if (command === "cancel") await api.cancelTask(runId, taskId!);
      else {
        const result = await api.handleAction(runId, key, command, warning?.ticket);
        if (result?.warning) setWarning(result);
        else if (command === "resume" || command === "redispatch") jump({ ...item, taskId: undefined, seq: 0 });
      }
    } catch (e) { setError(cleanError(e)); }
    finally { setBusy(false); }
  };
  const reason = item.waitReason && waitReasonText(item.waitReason,
    "taskId" in item.waitReason && item.waitReason.taskId === taskId ? item.taskNumber : undefined);
  const icon = kind === "approval" ? "permissions" : kind === "verification" ? "verify" : kind;
  const label = kind === "review" ? "前往审查" : kind === "verification" ? "查看验证" : kind === "question" ? "去回复" :
    kind === "approval" && !item.native ? "前往审批" : taskId ? "查看任务" : "查看对话";
  const markHandled = !blocked && (kind === "failed" || kind === "verification" || kind === "question");
  return (
    <article className="action-card" data-kind={kind} data-run={runId} aria-label={project + " · " + item.title}>
      <div className="action-glyph"><WorkspaceIcon name={icon} size={21} /></div>
      <div className="action-copy">
        <div className="action-source">
          <b>{actionLabels[kind]}</b>
          <span className="action-project" title={project}>{project}</span>
          <span className="action-thread" title={item.thread}>{item.thread}</span>
          {!!item.suspended && <span className="action-blocked">挂起 {item.suspended} 项</span>}
        </div>
        <h2 title={item.title}>{item.title}</h2>
        <div className="action-detail">{item.detail}</div>
        {reason && <div className="action-reason" title={reason}>{reason}</div>}
      </div>
      <div className="action-side">
        <div className="action-time">
          {blocked > 0 && <span className="action-blocked">阻塞 {blocked} 项</span>}
          <time dateTime={new Date(item.since).toISOString()} title={new Date(item.since).toLocaleString()}>
            <WorkspaceIcon name="elapsed" size={14} />{duration(now - item.since)}
          </time>
        </div>
        <div className="action-buttons">
          {kind === "interrupted" && !abandoning && (
            <>
              <button className="action-minor" disabled={busy} onClick={() => setAbandoning(true)}>安全放弃</button>
              {item.canRedispatch && !warning &&
                <button className="btn small" data-command="redispatch" disabled={busy} onClick={() => void act("redispatch")}
                  title="用原指令和目标文件重新排队，成员改动仍需审查">重新派发</button>}
              <button className="btn small primary" data-command="resume" disabled={busy} onClick={() => void act("resume")}>
                {warning ? "确认按新版本继续" : "继续任务"}
              </button>
            </>
          )}
          {kind === "conflict" && <button className="action-minor" data-command="cancel" disabled={busy} onClick={() => void act("cancel")}>取消本次派工</button>}
          {markHandled && <button className="action-minor" disabled={busy} onClick={() => void act("resolve")}
            title="仅移出等我处理，不改变任务或验证状态">已处理</button>}
          <button className="action-jump" disabled={busy} onClick={() => jump(item)}>
            {label}<WorkspaceIcon name="forward" size={15} />
          </button>
        </div>
      </div>
      {(item.quotaPause || !!item.related?.length) && <div className="action-extra">
        {item.quotaPause && <ResumeControls runId={runId} pause={item.quotaPause} />}
        {!!item.related?.length && <details className="related-alerts">
          <summary>另有 {item.related.length} 项相同提醒</summary>
          {item.related.map(other => <button key={other.runId + other.key} className="action-jump" onClick={() => jump(other)}>
            {other.thread} · {other.title}<WorkspaceIcon name="forward" size={14} />
          </button>)}
        </details>}
      </div>}
      {(error || abandoning || warning) && <div className="action-warning" role="alert">
        {error && <div>{error}</div>}
        {abandoning ? <>
          将清除本次恢复记录。已经写入的文件会保留。
          <button className="btn small" onClick={() => setAbandoning(false)}>返回</button>
          <button className="btn small" disabled={busy} onClick={() => void act("abandon")}>确认放弃</button>
        </> : warning && <>{warning.warning}<div>{warning.changed?.join("、")}</div></>}
      </div>}
    </article>
  );
}

export function ActionCenter({ items, projects, jump, close, error, focusRun }: {
  items: ActionItem[]; projects: Project[]; jump: Jump; close: () => void; error: string; focusRun?: string;
}) {
  const [filter, setFilter] = useState<ActionFilter>(() => focusRun
    ? { kind: "interrupted", projectId: items.find(a => a.runId === focusRun)?.projectId }
    : {});
  useEffect(() => {
    if (!focusRun) return;
    document.querySelector<HTMLElement>('.action-card[data-run="' + CSS.escape(focusRun) + '"] [data-command="resume"]')?.focus();
  }, [focusRun]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    const back = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) close(); };
    window.addEventListener("keydown", back);
    return () => window.removeEventListener("keydown", back);
  }, [close]);
  const names = useMemo(() => new Map(projects.map(p => [p.id, p.name])), [projects]);
  const results = useMemo(() => filterActions(items, filter, names), [items, filter, names]);
  const unique = new Set(items.map(a => a.projectId));
  const blocked = items.reduce((n, a) => n + affectedTasks(a), 0);
  const active = !!(filter.projectId || filter.kind);
  return (
    <main className="action-center" aria-label="等我处理">
      <div className="action-content">
        <header className="action-heading">
          <div>
            <h1>等我处理</h1>
            <p>{items.length ? <>{unique.size} 个项目 · {items.length} 项待处理{blocked > 0 && <> · <strong>{blocked} 项下游任务受阻</strong></>}</> : "汇总所有项目中需要你确认的事项"}</p>
          </div>
          <button className="action-back" onClick={close}>返回工作区 <kbd>Esc</kbd></button>
        </header>
        <div className="action-toolbar">
          <label><WorkspaceIcon name="folder" /><select aria-label="筛选项目" value={filter.projectId ?? ""}
            onChange={e => setFilter({ ...filter, projectId: e.target.value })}>
            <option value="">全部项目</option>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            {unique.has(undefined) && <option value="legacy">未归类</option>}
          </select></label>
          <label><WorkspaceIcon name="inbox" /><select aria-label="筛选事项类型" value={filter.kind ?? ""}
            onChange={e => setFilter({ ...filter, kind: e.target.value as ActionKind })}>
            <option value="">全部类型</option>
            {kinds.map(k => <option value={k} key={k}>{actionLabels[k]}</option>)}
          </select></label>
          {active && <button className="action-minor" onClick={() => setFilter({ sort: filter.sort })}>清除筛选</button>}
          <label className="action-sort"><WorkspaceIcon name="sorter" /><select aria-label="排序方式" value={filter.sort ?? "priority"}
            onChange={e => setFilter({ ...filter, sort: e.target.value as ActionFilter["sort"] })}>
            <option value="priority">阻塞与优先级</option>
            <option value="oldest">等待最久</option>
            <option value="newest">最新收到</option>
            <option value="project">按项目</option>
            <option value="kind">按事项类型</option>
          </select></label>
        </div>
        {error && <div className="action-warning" role="alert">{error}</div>}
        <div className="action-list">
          {results.map(item => <ActionCard key={item.runId + ":" + item.key} item={item}
            project={names.get(item.projectId ?? "") ?? "未归类"} jump={jump} now={now} />)}
          {!error && !results.length && <div className="action-empty">
            <WorkspaceIcon name="inbox" size={38} />
            <h2>{active ? "没有匹配的事项" : "目前没有需要你处理的事项"}</h2>
            {active && <button className="btn small" onClick={() => setFilter({})}>查看全部</button>}
          </div>}
        </div>
      </div>
    </main>
  );
}
