import { useEffect, useMemo, useState } from "react";
import { actionLabels, filterActions, type ActionCommand, type ActionItem, type ActionKind, type ActionFilter, type ActionResult, type ActionView } from "../../shared/actions";
import type { Project, RunMeta } from "../../shared/types";
import { cleanError } from "./display";
import { waitReasonText } from "./derive";
import { affectedTasks } from "../../shared/actions";
import { ResumeControls } from "./QuotaResume";
import { WorkspaceIcon } from "./WorkspaceIcon";
import { needText, taskLabel } from "./needs";
import { Reply } from "./ControlReply";
import { coordinatorItem } from "./useCoordination";
import "./actions.css";

const api = window.mao;
const kinds = Object.keys(actionLabels) as ActionKind[];
const archiveLabels = { ...actionLabels, verification: "验证记录" };
const archiveTime = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

export function useActions(projects: Project[], account: string, view: ActionView | null = "pending") {
  const [items, setItems] = useState<ActionItem[]>([]);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  useEffect(() => { setItems([]); setError(""); setLoaded(false); }, [account, view]);
  useEffect(() => {
    if (!view) return;
    let disposed = false, pending = false, busy = false;
    let timer: number | undefined, expiry: number | undefined;
    const refresh = async () => {
      if (disposed) return;
      if (busy) { pending = true; return; }
      busy = true;
      try {
        const next = await api.listActions?.(view) ?? [];
        if (!disposed) {
          setItems(next);
          setError("");
          // An ordinary failure can age out even with no new run events.
          window.clearTimeout(expiry);
          const end = next.reduce((min, item) => Math.min(min, item.expiresAt ?? Infinity), Infinity);
          if (Number.isFinite(end)) expiry = window.setTimeout(() => void refresh(), Math.max(50, Math.min(end - Date.now() + 10, 2_000_000_000)));
        }
      } catch (e) {
        if (!disposed) setError(cleanError(e));
      } finally {
        busy = false;
        if (!disposed) setLoaded(true);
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
      window.clearTimeout(expiry);
      window.removeEventListener("focus", changed);
    };
  }, [projects, account, view]);
  return { items, error, loaded };
}

export function duration(ms: number) {
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return "不足 1 分钟";
  if (mins < 60) return mins + " 分钟";
  if (mins < 1440) return Math.floor(mins / 60) + " 小时" + (mins % 60 ? " " + mins % 60 + " 分钟" : "");
  return Math.floor(mins / 1440) + " 天 " + Math.floor((mins % 1440) / 60) + " 小时";
}

type Jump = (item: ActionItem) => void;

function ActionCard({ item, project, jump, now, run, takesSteering }: {
  item: ActionItem; project: string; jump: Jump; now: number; run?: RunMeta; takesSteering: (run: RunMeta) => boolean;
}) {
  const [replying, setReplying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [abandoning, setAbandoning] = useState(false);
  const [warning, setWarning] = useState<ActionResult>();
  const [error, setError] = useState("");
  const { kind, runId, key, taskId, blocked } = item;
  const archived = item.archivedAt !== undefined;
  const time = item.archivedAt ?? item.since;
  const act = async (command: ActionCommand | "cancel") => {
    if (busy || archived) return;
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
  const label = coordinatorItem(item) ? "查看统筹" : archived ? "查看原对话" : kind === "review" ? "前往审查" : kind === "verification" ? "查看验证" : kind === "question" ? "去回复" :
    kind === "approval" && !item.native ? "前往审批" : taskId ? "查看任务" : "查看对话";
  const markHandled = !coordinatorItem(item) && !archived && !blocked && (kind === "failed" || kind === "verification" || kind === "question");
  return (
    <article className="action-card" data-kind={kind} data-run={runId} aria-label={project + " · " + item.title}>
      <div className="action-glyph"><WorkspaceIcon name={icon} size={21} /></div>
      <div className="action-copy">
        <div className="action-source">
          <b>{coordinatorItem(item) ? "项目统筹" : archived ? archiveLabels[kind] : actionLabels[kind]}</b>
          <span className="action-project" title={project}>{project}</span>
          <span className="action-thread" title={item.thread}>{item.thread}</span>
          {!!item.suspended && <span className="action-blocked">挂起 {item.suspended} 项</span>}
        </div>
        <h2 title={item.title}>{kind === "interrupted" ? needText(item) : item.title}</h2>
        {kind === "interrupted" && item.taskId && <div className="action-task" title={item.title}>{taskLabel(item.title)}</div>}
        {(!archived || kind === "failed" || kind === "verification") && <div className="action-detail">{item.detail}</div>}
        {!archived && reason && <div className="action-reason" title={reason}>{reason}</div>}
      </div>
      <div className="action-side">
        <div className="action-time">
          {archived ? <span>已处理</span> : blocked > 0 && <span className="action-blocked">阻塞 {blocked} 项</span>}
          <time dateTime={new Date(time).toISOString()} title={new Date(time).toLocaleString()}>
            {archived ? archiveTime.format(time) : <><WorkspaceIcon name="elapsed" size={14} />{duration(now - item.since)}</>}
          </time>
        </div>
        <div className="action-buttons">
          {!archived && kind === "interrupted" && !abandoning && (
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
          {!archived && kind === "conflict" && <button className="action-minor" data-command="cancel" disabled={busy} onClick={() => void act("cancel")}>取消本次派工</button>}
          {!archived && kind === "question" && run && <button className="action-minor" data-command="reply"
            aria-expanded={replying} disabled={busy} onClick={() => setReplying(!replying)}>{replying ? "收起" : "直接回复"}</button>}
          {markHandled && <button className="action-minor" data-command="resolve" disabled={busy} onClick={() => void act("resolve")}
            title="将此事项归档，保留原对话和任务状态">标为已处理</button>}
          <button className="action-jump" disabled={busy} onClick={() => jump(item)}>
            {label}<WorkspaceIcon name="forward" size={15} />
          </button>
        </div>
      </div>
      {replying && run && <div className="cc-more"><Reply run={run} steer={takesSteering(run)}
        placeholder={run.status === "running" && !takesSteering(run) ? "本轮结束后交给组长处理" : "回复组长"} done={() => setReplying(false)} /></div>}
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

export function ActionCenter({ items: pending, projects, runs, takesSteering, jump, error: pendingError, focusRun, account }: {
  items: ActionItem[]; projects: Project[]; jump: Jump; runs: Map<string, RunMeta>; takesSteering: (r: RunMeta) => boolean; error: string; focusRun?: string; account: string;
}) {
  const [archived, setArchived] = useState(false);
  const history = useActions(projects, account, archived ? "archived" : null);
  const items = archived ? history.items : pending;
  const error = archived ? history.error : pendingError;
  const loading = archived && !history.loaded;
  const [pendingFilter, setPendingFilter] = useState<ActionFilter>(() => focusRun
    ? { kind: "interrupted", projectId: pending.find(a => a.runId === focusRun)?.projectId }
    : {});
  const [archiveFilter, setArchiveFilter] = useState<ActionFilter>({});
  const filter = archived ? archiveFilter : pendingFilter;
  const setFilter = archived ? setArchiveFilter : setPendingFilter;
  const heading = archived ? "已归档" : "待我处理";
  const labels = archived ? archiveLabels : actionLabels;
  useEffect(() => {
    if (!focusRun) return;
    document.querySelector<HTMLElement>('.action-card[data-run="' + CSS.escape(focusRun) + '"] [data-command="resume"]')?.focus();
  }, [focusRun]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);
  const names = useMemo(() => new Map(projects.map(p => [p.id, p.name])), [projects]);
  const results = useMemo(() => filterActions(items, filter, names), [items, filter, names]);
  const unique = new Set(items.map(a => a.projectId));
  const blocked = items.reduce((n, a) => n + affectedTasks(a), 0);
  const active = !!(filter.projectId || filter.kind);
  return (
    <section className="action-inbox" aria-label={heading} data-archived={archived}>
      <header className="action-nav">
        <p aria-live="polite">{loading ? "正在读取归档记录…" : items.length
          ? <>{unique.size} 个项目 · {items.length} 项{archived ? "已归档" : "待处理"}{blocked > 0 && <> · <strong>{blocked} 项下游任务受阻</strong></>}</>
          : archived ? "在这里查找已处理的事项" : "汇总所有项目中需要你确认的事项"}</p>
        <button className="action-back action-switch" data-view={archived ? "pending" : "archived"} onClick={() => setArchived(!archived)}>
          <WorkspaceIcon name={archived ? "inbox" : "archive"} size={16} />{archived ? "返回待处理" : "已归档"}
        </button>
      </header>
      {archived ? <p className="action-info">这里保存你标为「已处理」的事项和权限审批记录。原对话保持不变。</p> :
        <details className="action-info fold">
          <summary>哪些事项会显示在这里？</summary>
          <p>这里列出需要审查、答复、授权、复验或恢复的事项，以及统筹提醒、发布确认和阻塞后续任务的问题。</p>
          <p>已完成、已停止或已归档对话中的旧错误不会计入。普通失败只显示最近 24 小时内未解决的记录，重试后移除旧错误。</p>
          <p>标为已处理后可在「已归档」查看。归档不会改变原对话、文件审查或验证结果。</p>
        </details>}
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
          {kinds.map(k => <option value={k} key={k}>{labels[k]}</option>)}
        </select></label>
        {active && <button className="action-minor" onClick={() => setFilter({ sort: filter.sort })}>清除筛选</button>}
        <label className="action-sort"><WorkspaceIcon name="sorter" /><select aria-label="排序方式" value={filter.sort ?? (archived ? "newest" : "priority")}
          onChange={e => setFilter({ ...filter, sort: e.target.value as ActionFilter["sort"] })}>
          {!archived && <option value="priority">阻塞与优先级</option>}
          <option value="oldest">{archived ? "最早归档" : "等待最久"}</option>
          <option value="newest">{archived ? "最近归档" : "最新收到"}</option>
          <option value="project">按项目</option>
          <option value="kind">按事项类型</option>
        </select></label>
      </div>
      {error && <div className="action-warning" role="alert">{error}</div>}
      <div className="action-list">
        {results.map(item => <ActionCard key={item.runId + ":" + item.key} item={item}
          project={names.get(item.projectId ?? "") ?? "未归类"} jump={jump} now={now} run={runs.get(item.runId)} takesSteering={takesSteering} />)}
        {!loading && !error && !results.length && <div className="action-empty">
          <WorkspaceIcon name={archived ? "archive" : "inbox"} size={38} />
          <h2>{active ? "没有匹配的事项" : archived ? "暂时没有已归档的事项" : "目前没有需要你处理的事项"}</h2>
          {active && <button className="btn small" onClick={() => setFilter({})}>查看全部</button>}
        </div>}
      </div>
    </section>
  );
}
