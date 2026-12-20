import { memo, useEffect, useLayoutEffect, useState } from "react";
import type { AuthInfo, Quota } from "../../shared/types";
import { ACT_ICON, fmtSec, fmtTokens, reviewSummary, usageLabel, taskState, waitText, who, type Card, type deriveTasks, type DispatchTask, type TaskCategory } from "./derive";
import { AgentQuota, PresenceAvatar, cleanError, Ticking } from "./display";
import { WorkspaceIcon } from "./WorkspaceIcon";
import type { DispatchExpansion } from "./dispatchExpansion";

type Model = ReturnType<typeof deriveTasks>;
type Props = {
  focusTask?: { id: string };
  model: Model;
  runId: string;
  running: boolean;
  visible: boolean;
  partial: boolean;
  quota: Quota;
  auth: AuthInfo | null;
  expansion: DispatchExpansion;
};

const filters = [
  ["running", "进行中"],
  ["waiting", "等待"],
  ["review", "待审查"],
  ["partial", "部分合并"],
  ["failed", "未通过"],
  ["cancelled", "已取消"],
] as const;

function reveal(element: HTMLElement) {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  element.scrollIntoView({ behavior: reduced ? "instant" : "smooth", block: "center" });
  element.classList.add("flash");
  setTimeout(() => element.classList.remove("flash"), 1400);
}

function jump(id: string) {
  const message = document.getElementById("del-" + id);
  if (message) reveal(message);
}

function statusText(card: Card, model: Model) {
  if (card.queued || card.waitReason?.kind === "stalled") return waitText(card, model.byId);
  if (card.status === "running" && !card.queued && !card.detached) return "进行中";
  return taskState(card).label;
}

function Duration({ card, active }: { card: Card; active: boolean }) {
  if (card.queued || card.suspended) return <>尚未开始</>;
  if (card.status === "running") return <Ticking since={card.startedAt} active={active} />;
  return <>{fmtSec(card.durationSec ?? ((card.endedAt ?? card.startedAt) - card.startedAt) / 1000)}</>;
}

const ACTIVITY_PAGE_SIZE = 60;

function AttemptActions({ card, onCancel, cancelling, expansion }: { card: Card; onCancel?: () => void; cancelling: boolean; expansion: DispatchExpansion }) {
  const { expanded, setExpanded } = expansion;
  const logOpen = expanded[`activity:${card.id}`] === true;
  const files = expanded[`files:${card.id}`] === true;
  const [logCount, setLogCount] = useState(ACTIVITY_PAGE_SIZE);
  const n = card.activity.length;
  return (
    <>
      <div className="task-actions">
        {n > 0 && (
          <button aria-expanded={logOpen} onClick={() => {
            setExpanded(`activity:${card.id}`, !logOpen);
            if (logOpen) setLogCount(ACTIVITY_PAGE_SIZE);
          }}>
            {logOpen ? "收起过程" : "过程 (" + n + ")"}
          </button>
        )}
        {!!card.files.length && !card.fileReviews?.length && (
          <button aria-expanded={files} onClick={() => setExpanded(`files:${card.id}`, !files)}>
            {files ? "收起文件" : "改动文件"}
          </button>
        )}
        <button className="task-jump" title="在对话中定位这次委派" onClick={() => jump(card.id)}>
          原对话
        </button>
        {onCancel && (
          <button className="task-cancel" title="取消这次委派并阻止依赖任务启动" disabled={cancelling} onClick={onCancel}>
            {cancelling ? "取消中" : "取消任务"}
          </button>
        )}
      </div>
      {logOpen && n > 0 && (
        <ul className="actlog" aria-label="执行过程">
          {n > logCount && (
            <li>
              <button onClick={() => setLogCount(logCount + ACTIVITY_PAGE_SIZE)}>加载更早的过程（剩余 {n - logCount} 条）</button>
            </li>
          )}
          {card.activity.slice(-logCount).map((a, i) => (
            <li key={Math.max(0, n - logCount) + i} className={a.kind}>
              <span className="at">{fmtSec((a.t - card.startedAt) / 1000)}</span> {ACT_ICON[a.kind]} {a.text}
            </li>
          ))}
        </ul>
      )}
      {files && !card.fileReviews?.length && card.files.length > 0 && (
        <ul className="files" aria-label="改动文件">
          {card.files.map((file, i) => (
            <li key={i} className={file[0] === "+" ? "add" : file[0] === "-" ? "del" : "mod"}>
              {file}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

const fileStates = {
  approved_written: ["✓", "已批准写入"],
  rejected: ["×", "已拒绝"],
  pending: ["◷", "待审查"],
  needs_reverify: ["◷", "已写入，需重新验证"],
};

function ReviewFiles({ card }: { card: Card }) {
  const review = reviewSummary(card);
  if (!review) return null;
  const recheck = card.verification?.status === "stale" || (review.written > 0 && review.written < review.total && !card.verification);
  return (
    <div className="review-files">
      <ul aria-label="逐文件审查">
        {card.fileReviews!.map((file) => {
          const [symbol, label] = fileStates[file.status];
          const expired = file.status === "pending" && card.expired;
          return (
            <li key={file.path} className={file.status}>
              <span>{symbol}</span> <code>{file.path}</code> <span>{expired ? "未批准，已失效" : label}</span>
            </li>
          );
        })}
      </ul>
      {recheck && <div className="reverify">◷ 集成测试 等待重新验证</div>}
      <div className="review-count">已提交 {review.total} 个文件 · 已写入 {review.written} 个文件</div>
    </div>
  );
}

type TaskControls = {
  onNavigate: (id: string) => void;
  onCancel: (id: string) => void;
  cancelling: Set<string>;
};

function Attempt({ card: c, label, current, context, controls }: { card: Card; label?: string; current: boolean; context: Props; controls: TaskControls }) {
  const { auth, quota, model, running, visible, expansion } = context;
  const { expanded, setExpanded } = expansion;
  const open = !label || (expanded[`attempt:${c.id}`] ?? (current || c.status === "running" || !!c.reviewId));
  const state = taskState(c);
  const tokens = c.tokens ?? c.liveTokens;
  const last = c.activity.at(-1);
  const authState = auth?.[c.who]?.state;
  const login = authState === "needed" || authState === "logging_in";
  const canCancel = running && c.status === "running" && /^d[a-f0-9]{16}$/.test(c.id);
  const check = c.verification;
  const result = state.label === "已通过" ? "审查通过" : statusText(c, model);
  const summary = c.expired
    ? "未批准，改动已丢弃"
    : c.reviewId
      ? "等待批准合并"
      : c.approved === false
        ? "合并已拒绝"
        : c.approved
          ? "已批准合并"
          : c.status === "done" && !c.verdict && !running && c.mode !== "discuss"
            ? "组长未单独给出审查结论"
            : "";
  return (
    <li
      className="task-attempt"
      id={"attempt-" + c.id}
      tabIndex={-1}
      data-state={state.tone}
    >
      {label && (
        <button className="attempt-title" aria-expanded={open} onClick={() => setExpanded(`attempt:${c.id}`, !open)}>
          <b>{label}</b>
          <span>{result}</span>
          <WorkspaceIcon name="right" size={14} />
        </button>
      )}
      {open && (
        <div className="attempt-meta" title={c.label + " · " + c.id}>
          {label && (
            <span>
              {who(c.who).name} · <Duration card={c} active={running && visible} />
            </span>
          )}
          {c.mode === "discuss" && <span>组长与副组长讨论</span>}
          {c.model && <span>{c.model}</span>}
          {tokens !== undefined && <span>{usageLabel(tokens, c.missingUsage)}</span>}
          {!!c.cachedTokens && <span>含缓存读取 {fmtTokens(c.cachedTokens)}</span>}
          {!!c.missingUsage && <span>{c.missingUsage} 次用量未知</span>}
          {c.status !== "running" && !c.fileReviews?.length && <span>{c.files.length} 个文件</span>}
          {c.resumed && <span className="resumed">续接上次</span>}
        </div>
      )}
      {open && c.selection && <div className="attempt-meta">{c.selection}</div>}
      {open && c.rework && <div className="repair-evidence">
        <b>自动返工 {c.rework.attempt}/{c.rework.max}</b>
        <span>{c.rework.reason || (c.rework.state === "passed" ? "复验通过" : "原成员 " + who(c.rework.author).name)}</span>
        <details><summary>{c.rework.failure.cases[0] || c.rework.failure.trace[0] || "查看失败摘要"}</summary>
          <pre>{[c.rework.failure.command, ...c.rework.failure.cases, ...c.rework.failure.trace,
            c.rework.failure.files.join("、")].join("\n")}</pre>
        </details>
      </div>}
      {open && (c.parentId || c.task.includes("\n") || c.task.length > 48) && <div className="attempt-prompt">{c.task}</div>}
      {c.status === "running" && !c.queued && (
        <div className={"attempt-live " + (login ? "error" : (last?.kind ?? ""))}>
          {login ? "等待登录，登录后自动继续" : last ? ACT_ICON[last.kind] + " " + last.text : "启动中…"}
        </div>
      )}
      {c.queued && c.waitReason?.kind === "quota" && (
        <div>{who(c.waitReason.agentId).name} · {new Date(c.waitReason.retryAt).toLocaleTimeString()} 重新检查额度</div>
      )}
      {c.dependsOn?.map((id, i) => {
        const dep = model.byId.get(id);
        if (!dep)
          return (
            <div className="muted" key={i}>
              前置任务未加载{context.partial && "，可在面板顶部加载更早的消息"}
            </div>
          );
        return (
          <button key={i} className="task-dependency" title={dep.card.task} onClick={() => controls.onNavigate(id)}>
            查看前置任务 #{dep.task.number} · {statusText(dep.card, model)} <span aria-hidden="true">↗</span>
          </button>
        );
      })}
      {c.error && <div className="card-error">{c.error}</div>}
      {c.preflight && !check && (
        <div className={"attempt-check " + (c.preflight.passed ? "muted" : "fail")}>
          隔离副本预检{c.preflight.passed ? "通过" : "失败 · " + c.preflight.summary}
        </div>
      )}
      {check && (
        <div className={"attempt-check " + (check.status === "stale" ? "reverify" : check.passed ? "pass" : "fail")}>
          <b>{check.status === "stale" ? "验证已过期" : check.passed ? "验证通过" : "验证失败"}</b>
          {check.status !== "stale" && check.source === "reported" && "（组长报告）"}
          {check.status !== "stale" && check.source === "snapshot" && "（已核对测试前后摘要）"}
          {" · "}{check.command}
          {check.status === "stale" && c.fileReviews?.length ? " · 修订 " + check.revision : " " + check.summary}
        </div>
      )}
      {open && <ReviewFiles card={c} />}
      {!c.fileReviews?.length && summary && <div>{summary}</div>}
      {c.verdict && (
        <div className="attempt-review">
          {(!label || (state.label !== "已通过" && state.label !== "需返工")) && (
            <b>
              {c.verdict.pass ? "审查通过" : "需返工"}
              {c.verdict.text && " · "}
            </b>
          )}
          {c.verdict.text}
        </div>
      )}
      {open && <AgentQuota id={c.who} quota={quota} auth={auth} model={c.model} />}
      {open && <AttemptActions card={c} expansion={expansion} cancelling={controls.cancelling.has(c.id)} onCancel={canCancel ? () => controls.onCancel(c.id) : undefined} />}
    </li>
  );
}

function TaskTotals({ attempts }: { attempts: Card[] }) {
  const models = new Set<string>();
  const files = new Set<string>();
  let tokens = 0, missing = 0, cached = 0;
  for (const card of attempts) {
    if (card.model) models.add(card.model);
    tokens += card.tokens ?? card.liveTokens ?? 0;
    missing += card.missingUsage ?? 0;
    cached += card.cachedTokens ?? 0;
    for (const path of card.files) files.add(path.replace(/^[+~-]\s*/, ""));
  }
  return (
    <div className="task-totals" title="各次委派的累计用量，文件按路径去重">
      <span className="compact-count">{attempts.length} 次委派</span>
      {models.size === 1 && <span>{[...models][0]}</span>}
      {models.size > 1 && <span>{models.size} 个模型</span>}
      {attempts.some((c) => c.tokens !== undefined || c.liveTokens !== undefined) && <span>{usageLabel(tokens, missing)}</span>}
      {cached > 0 && <span>含缓存读取 {fmtTokens(cached)}</span>}
      {missing > 0 && <span>{missing} 次未知</span>}
      {files.size > 0 && <span>{files.size} 个文件</span>}
    </div>
  );
}

function TaskDetails({ task, context, controls }: { task: DispatchTask; context: Props; controls: TaskControls }) {
  const { attempts } = task;
  const orphan = task.id !== attempts[0].id;
  let rework = 0,
    retry = 0;
  return (
    <div className="task-detail" id={"details-" + task.id}>
      {attempts.length > 1 && <TaskTotals attempts={attempts} />}
      {orphan && <div className="small">原任务未加载，以下仅显示已加载的委派。</div>}
      <ol className={attempts.length > 1 ? "task-chain" : ""} aria-label="委派与返工过程">
        {attempts.map((card, i) => {
          let label: string | undefined;
          if (orphan) label = card.attemptKind === "rework" ? "返工" : card.attemptKind === "retry" ? "重试" : "再次委派";
          else if (i > 0) label = card.attemptKind === "rework" ? "第 " + ++rework + " 次返工" : "第 " + ++retry + " 次重试";
          else if (attempts.length > 1) label = "首次提交";
          return <Attempt key={card.id} card={card} current={card === task.current} label={label} context={context} controls={controls} />;
        })}
      </ol>
    </div>
  );
}

export const DispatchTasks = memo(function DispatchTasks(props: Props) {
  const { tasks, counts, byId } = props.model;
  const { expanded, setExpanded } = props.expansion;
  const [filter, setFilter] = useState<TaskCategory | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(new Set<string>());
  const [error, setError] = useState("");
  const active = filter && counts[filter] ? filter : null;

  useEffect(() => {
    if (filter && !active) setFilter(null);
  }, [filter, active]);
  // Permit a jump to a filtered-out predecessor. Restore focus to the exact
  // delegation after React has mounted its timeline, even for a retry.
  useLayoutEffect(() => {
    if (!target) return;
    const node = document.getElementById("attempt-" + target);
    if (node) {
      node.focus({ preventScroll: true });
      reveal(node);
    }
    setTarget(null);
  }, [target]);

  const controls: TaskControls = {
    cancelling,
    onNavigate(id) {
      const task = byId.get(id)?.task;
      if (!task) return;
      if (active !== task.category) setFilter(null);
      setExpanded(`task:${task.id}`, true);
      setExpanded(`attempt:${id}`, true);
      setTarget(id);
    },
    async onCancel(id) {
      setError("");
      setCancelling((prev) => new Set(prev).add(id));
      try {
        await window.mao.cancelTask(props.runId, id);
      } catch (e) {
        setError(cleanError(e));
        setCancelling((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    },
  };
  useEffect(() => {
    if (props.focusTask) controls.onNavigate(props.focusTask.id);
  }, [props.focusTask]);
  if (!tasks.length)
    return (
      <div className="empty-small pad">
        {props.partial ? "已加载的消息中没有委派任务" : props.running ? "组长正在处理，尚未分派任务" : "本次对话没有委派任务"}
      </div>
    );
  return (
    <section className="card task-list" aria-label="任务与委派记录">
      <div className="task-progress">
        <div className="ov-head">
          <b>任务进度</b>
          <span>
            {counts.done} / {tasks.length} 已完成
          </span>
        </div>
        <div className="task-meter" role="progressbar" aria-label="已完成任务" aria-valuenow={counts.done} aria-valuemin={0} aria-valuemax={tasks.length}>
          <div style={{ width: (counts.done / tasks.length) * 100 + "%" }} />
        </div>
        {counts.done === tasks.length ? (
          <div className="task-reviewed">{props.model.passed ? "其中 " + props.model.passed + " 项审查通过" : "暂无单独的审查通过记录"}</div>
        ) : (
          <div className="task-summary" role="group" aria-label="按任务状态筛选">
            <button className="all" aria-pressed={!active} onClick={() => setFilter(null)}>
              全部 {tasks.length}
            </button>
            {filters.map(
              ([key, label]) =>
                counts[key] > 0 && (
                  <button key={key} className={key} aria-pressed={active === key} onClick={() => setFilter(active === key ? null : key)}>
                    {label} {counts[key]}
                  </button>
                ),
            )}
          </div>
        )}
      </div>
      {error && (
        <div role="alert" className="card-error">
          {error}
        </div>
      )}
      {tasks.map((task) => {
        if (active && task.category !== active) return null;
        const { current, attempts, state } = task;
        const open = expanded[`task:${task.id}`] === true;
        const original = attempts[0];
        const title = original.task.trimStart().slice(0, 160).split("\n", 1)[0];
        return (
          <div key={task.id} className="task-row" data-state={state.tone}>
            <button
              className="task-toggle"
              aria-expanded={open}
              aria-controls={open ? "details-" + task.id : undefined}
              title={original.task.slice(0, 500)}
              onClick={() => setExpanded(`task:${task.id}`, !open)}
            >
              <PresenceAvatar who={current.who} size={28} />
              <span className="dispatch-label">
                <b>
                  <span className="task-number">#{task.number}</span> {title}
                </b>
                <small title={attempts.length > 1 ? attempts.length + " 次委派的累计执行耗时" : undefined}>
                  <span>{who(current.who).name}</span> ·{" "}
                  {task.starts.length ? (
                    <Ticking since={task.starts} offset={task.seconds} active={props.running && props.visible} />
                  ) : current.queued && !task.seconds ? (
                    "尚未开始"
                  ) : (
                    fmtSec(task.seconds)
                  )}
                  {attempts.length > 1 && <span className="task-count"> · {attempts.length} 次委派</span>}
                </small>
              </span>
              <span className={"task-state " + task.category}>{statusText(current, props.model)}</span>
              <WorkspaceIcon name="right" size={15} />
            </button>
            {open && <TaskDetails task={task} context={props} controls={controls} />}
          </div>
        );
      })}
    </section>
  );
});
