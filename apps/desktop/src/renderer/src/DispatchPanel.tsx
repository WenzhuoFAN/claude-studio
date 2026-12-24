import { memo, useMemo, useState } from "react";
import { DEFAULT_GROUP_ID, allGroups, newGroupId, resolveGroup, type GroupPresets } from "../../shared/groups";
import { DEFAULT_OPTS } from "../../shared/models";
import type { AgentDef, AuthInfo, Board, Project, Quota, RunEvent, RunMeta, RunOptions } from "../../shared/types";
import { type deriveTasks, dispatchUsage, usageLabel, fmtSec, fmtTokens, leadWaiting, who } from "./derive";
import { AgentQuota, PresenceAvatar, STATUS_TEXT, Ticking, cleanError } from "./display";
import { DispatchTasks } from "./DispatchTasks";
import { useDispatchExpansion, type DispatchExpansion } from "./dispatchExpansion";
import { WorkspaceIcon } from "./WorkspaceIcon";

interface PanelProps {
  focusTask?: { id: string };
  scope?: string;
  visible: boolean;
  earlier?: "loading" | "ready" | "failed";
  loadEarlier: () => void;
  model: ReturnType<typeof deriveTasks>;
  agentModels?: RunOptions["agentModels"];
  usage: ReturnType<typeof dispatchUsage>;
  meta: RunMeta | null;
  project: Project | null;
  events: RunEvent[];
  running: boolean;
  board?: Board;
  runs: RunMeta[];
  quota: Quota;
  auth: AuthInfo | null;
  agents: AgentDef[];
  presets: GroupPresets | null;
  onManageGroups: () => void;
  onOpenRun: (id: string) => void;
}

const mao = window.mao;

type PanelDisclosure = { open: boolean; onToggle: () => void };

/** Select a group here. Edit presets in 设置 → 工作组. */
const WorkGroupCard = memo(function WorkGroupCard({
  project,
  meta,
  agents,
  running,
  presets,
  expansion,
  onManage,
}: {
  project: Project;
  meta: RunMeta | null;
  agents: AgentDef[];
  running: boolean;
  presets: GroupPresets | null;
  expansion: DispatchExpansion;
  onManage: () => void;
}) {
  const groups = allGroups(presets, agents);
  const curId = (meta ? meta.options?.groupId : newGroupId(presets)) || DEFAULT_GROUP_ID;
  const cur = groups.find((group) => group.id === curId) ?? groups[0];
  const { expanded, setExpanded } = expansion;
  const open = expanded.group === true;
  const members = cur.members;
  const nextLead = running && meta?.turnLead && meta.turnLead !== cur.lead;
  const [err, setErr] = useState("");
  const pick = async (id: string) => {
    setErr("");
    try {
      if (meta) await mao.setRunOptions(meta.id, { ...DEFAULT_OPTS, ...meta.options, groupId: id });
      await mao.setDefaultGroup(id); // new conversations start with the one picked last
    } catch (e) {
      setErr(cleanError(e));
    }
  };
  const nameOf = (id: string) => (id === "claude" ? who(id).name : (agents.find((a) => a.id === id)?.name ?? id));
  return (
    <div className="card wgcard">
      <button className="wg-toggle" aria-expanded={open} aria-controls={open ? "group-settings" : undefined} onClick={() => setExpanded("group", !open)}>
        <span className="wg-avatars" aria-hidden="true">
          {[cur.lead, ...members.slice(0, 3).map((m) => m.id)].map((id) => (
            <PresenceAvatar key={id} who={id} size={26} />
          ))}
        </span>
        <span className="dispatch-label">
          <b title={cur.name}>{cur.id === DEFAULT_GROUP_ID ? "默认工作组" : cur.name}</b>
          <small>
            {nameOf(cur.lead)} 组长 · {members.length + 1} 人
          </small>
        </span>
        <WorkspaceIcon name="right" size={16} />
      </button>
      {nextLead && (
        <div className="wg-note">
          本轮由 {nameOf(meta.turnLead!)} 带队，下一轮切换为 {nameOf(cur.lead)}
        </div>
      )}
      {open && (
        <div className="wg-settings" id="group-settings">
          <div className="wg-head">
            <b>{nextLead ? "下一轮" : "工作组"}</b>
            <select
              aria-label="选择工作组"
              value={groups.some((g) => g.id === curId) ? curId : DEFAULT_GROUP_ID}
              onChange={(e) => pick(e.target.value)}
              title={meta ? (running ? "改动从下一轮生效" : "这个对话接下来由哪个工作组完成") : "新对话用哪个工作组"}
            >
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name.includes(nameOf(g.lead)) ? g.name : `${g.name}（${nameOf(g.lead)} 组长）`}
                </option>
              ))}
            </select>
            <button className="linkbtn small" onClick={onManage} title="在设置里新建、编辑、排序工作组预设">
              管理预设
            </button>
          </div>
          <div className="wg-members" id="workgroup-members">
            <span className="wg-m lead" title="组长：规划、委派、审查">
              <PresenceAvatar who={cur.lead} size={22} />
              <span className="wg-name" title={nameOf(cur.lead)}>
                {nameOf(cur.lead)}
              </span>
              <span className="tag role r-lead">组长</span>
            </span>
            {members.map((m) => (
              <span key={m.id} className="wg-m" title={m.id === cur.deputy ? "副组长：组长分工前和它讨论" : "组员：按各自擅长接组长派的活"}>
                <PresenceAvatar who={m.id} size={22} />
                <span className="wg-name" title={nameOf(m.id)}>
                  {nameOf(m.id)}
                </span>
                {m.id === cur.deputy ? <span className="tag deputy role r-deputy">副组长</span> : <span className="tag role r-member">组员</span>}
              </span>
            ))}
          </div>
          {(project.allowRules?.length ?? 0) > 0 && (
            <details className="wg-rules" open={expanded.rules === true} onToggle={e => setExpanded("rules", e.currentTarget.open)}>
              <summary className="small muted">本项目总是允许的命令（{project.allowRules!.length}）</summary>
              {project.allowRules!.map((r) => (
                <span key={r} className="wg-rule" title={r}>
                  {r.replace(/^(\w+)\((.*):\*\)$/, "$2")}
                  <button
                    className="tag-x"
                    onClick={() => mao.setProjectRules(project.id, [r], false).catch((e) => setErr(cleanError(e)))}
                    aria-label="取消"
                    title="不再总是允许"
                  >
                    ×
                  </button>
                </span>
              ))}
            </details>
          )}
          {running && !nextLead && <div className="muted small">工作组变更从下一轮生效</div>}
        </div>
      )}
      {err && (
        <div role="alert" className="wg-note bad-text">
          {err}
        </div>
      )}
    </div>
  );
});

const QUOTA_PREVIEW = 6;

type GroupQuotaProps = Pick<PanelProps, "agents" | "agentModels" | "presets" | "meta" | "running" | "quota" | "auth"> & {
  expansion: DispatchExpansion;
};

const GroupQuota = memo(function GroupQuota({ agents, agentModels, presets, meta, running, quota, auth, expansion }: GroupQuotaProps) {
  const selected = meta ? meta.options?.groupId : newGroupId(presets);
  const group = resolveGroup(presets, selected, agents);
  const lead = running && meta?.turnLead ? meta.turnLead : group.lead;
  const ids = [...new Set([lead, group.lead, ...group.members.map(m => m.id)])];
  const { expanded, setExpanded } = expansion;
  const open = expanded.quota !== false;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Background readings update the numbers quietly. Only a refresh the user asked for shows its progress.
  const reading = (id: string) => busy && !!quota.refreshing?.includes(who(id).agy ? "gemini" : id);
  const pending = ids.filter(reading);
  const refresh = async () => {
    setBusy(true);
    setError("");
    try {
      await mao.refreshQuota(ids.filter(id => !reading(id)));
    } catch {
      setError("刷新失败，请稍后重试");
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card group-quota" aria-label="剩余额度与余额">
      <div className="quota-head">
        <button className="quota-toggle" aria-expanded={open} onClick={() => setExpanded("quota", !open)}>
          <b>剩余额度</b>
          <WorkspaceIcon name="right" size={14} />
        </button>
        {open && (
          <button className="quota-refresh" disabled={busy && !pending.length} onClick={refresh} aria-label="刷新额度和余额"
            title="手动读取工作组的订阅额度、API 余额和智谱资源包，包含已关闭后台读取的 Gemini。Claude 在对话运行时更新。">
            <WorkspaceIcon name="refresh" size={13} />{pending.length ? "刷新中 " + pending.length : busy ? "刷新中…" : "刷新"}
          </button>
        )}
      </div>
      {open && (
        <div className="quota-list">
          {(expanded.allQuotas ? ids : ids.slice(0, QUOTA_PREVIEW)).map(id => (
            <div key={id} className="quota-row" data-member={id} aria-busy={reading(id)}>
              <PresenceAvatar who={id} size={19} />
              <span className="quota-name" title={who(id).name + (reading(id) ? " · 正在刷新" : "")}>{who(id).name}</span>
              <AgentQuota id={id} quota={quota} auth={auth} model={agentModels?.[id]?.model} effort={agentModels?.[id]?.effort} compact />
            </div>
          ))}
          {ids.length > QUOTA_PREVIEW && (
            <button className="linkbtn quota-more" aria-expanded={!!expanded.allQuotas} onClick={() => setExpanded("allQuotas", !expanded.allQuotas)}>
              {expanded.allQuotas ? "收起更多成员" : "查看其余 " + (ids.length - QUOTA_PREVIEW) + " 位成员"}
            </button>
          )}
          {error && <div role="alert" className="bad-text">{error}</div>}
        </div>
      )}
    </section>
  );
});

type SummaryProps = Pick<PanelProps, "model" | "usage" | "running" | "visible" | "events" | "quota" | "auth" | "presets" | "agents"> & PanelDisclosure & {
  meta: RunMeta;
  partial: boolean;
};

function Overview({ meta, running, visible, model, usage: compact, partial, events, presets, agents, quota, auth, open, onToggle }: SummaryProps) {
  const usage = useMemo(
    () => (open && meta.tokens ? dispatchUsage(model, events, meta, partial) : compact),
    [compact, open, model, events, meta.tokens, meta.cachedTokens, meta.missingUsage, partial],
  );
  const group = useMemo(() => resolveGroup(presets, meta.options?.groupId, agents), [presets, meta.options?.groupId, agents]);
  const lead = meta.turnLead ?? group.lead;
  const members = open
    ? [...new Set([lead, ...group.members.map((m) => m.id), ...usage.members.keys()])].filter((id) => id === lead || usage.members.has(id))
    : [];
  const waiting = open && running && leadWaiting(events);
  return (
    <section className="overview">
      <button className="overview-toggle" aria-expanded={open} onClick={onToggle}>
        <b>对话概览</b>
        <span className="dispatch-mini" title="整个对话的总耗时和用量，包含组长、所有成员及正在执行的委派上报的用量">
          <span>
            {running ? <Ticking since={meta.startedAt} active={visible} /> : fmtSec(((meta.endedAt ?? meta.lastAt ?? meta.startedAt) - meta.startedAt) / 1000)}
          </span>
          <span>{usageLabel(usage.reported ? usage.total : undefined, usage.missing)}</span>
        </span>
        <WorkspaceIcon name="right" size={15} />
      </button>
      {open && (
        <div className="overview-body">
          <div className="overview-counts">
            <b>
              {model.tasks.length} 项任务 · {model.byId.size} 次委派
            </b>
            <span>
              {model.passed} 项审查通过 · {model.reworks} 次返工{model.retries > 0 && " · " + model.retries + " 次重试"}
            </span>
            {usage.cached > 0 && <span title="总量已包含缓存读取。未单列缓存的调用按原始用量计入，实际费用以服务商为准。">
              已知缓存读取 {fmtTokens(usage.cached)} · 扣除后 {fmtTokens(Math.max(0, usage.total - usage.cached))}
            </span>}
            {usage.missing > 0 && <span>有 {usage.missing} 次调用未上报完整用量，仅合计已知部分</span>}
            {(usage.tools > 0 || !!meta.sessionResumed) && (
              <span>
                {[usage.tools && "工具 " + usage.tools + " 次", meta.sessionResumed && "续接会话 " + meta.sessionResumed + " 次"].filter(Boolean).join(" · ")}
              </span>
            )}
          </div>
          {members.map((id) => {
            const p = usage.members.get(id);
            const isLead = id === lead;
            const role = isLead ? "组长" : group.deputy === id ? "副组长" : "组员";
            const state = isLead
              ? waiting
                ? "waiting"
                : running
                  ? "running"
                  : meta.status === "done"
                    ? "done"
                    : "failed"
              : p?.running
                ? "running"
                : p?.review || p?.queued || p?.partial || p?.reverify
                  ? "waiting"
                  : p?.failed
                    ? "failed"
                    : p?.cancelled
                      ? "cancelled"
                      : "done";
            const status = isLead
              ? waiting
                ? "等待中"
                : running
                  ? "工作中"
                  : STATUS_TEXT[meta.status]
              : p?.running
                ? "进行中"
                : p?.review
                  ? "待审查"
                  : p?.queued
                    ? "排队中"
                    : p?.reverify
                      ? p.reverify + " 项需重新验证"
                      : p?.partial
                        ? p.partial + " 项部分合并"
                        : p?.failed
                          ? p.failed + " 项未通过"
                          : p?.cancelled
                            ? p.cancelled + " 项取消"
                            : "完成";
            return (
              <div key={id} className="part">
                <PresenceAvatar who={id} size={28} />
                <div className="part-main">
                  <div className="part-top">
                    <b title={who(id).name}>{who(id).name}</b>
                    <span className="card-role">{role}</span>
                    <span className={"pill " + state}>{status}</span>
                  </div>
                  <div className="part-stats">
                    {usageLabel(p?.reported ? p.tokens : undefined, p?.missing)}
                    {!!p?.cached && " · 含缓存读取 " + fmtTokens(p.cached)}
                    {!!p?.missing && " · "+p.missing+" 次未知"}
                    {!isLead && p?.led && " · 曾带队"}
                    {!!p?.count && (
                      <>
                        {" · "}
                        {p.count} 次委派
                        {p.since !== undefined ? (
                          <>
                            {" "}
                            · <Ticking since={p.since} active={visible && running} offset={p.seconds} />
                          </>
                        ) : (
                          p.seconds > 0 && " · " + fmtSec(p.seconds)
                        )}
                        {p.passed > 0 && " · " + p.passed + " 项审查通过"}
                        {p.rework > 0 && " · " + p.rework + " 次返工"}
                      </>
                    )}
                  </div>
                  <AgentQuota id={id} quota={quota} auth={auth} model={meta.options?.agentModels?.[id]?.model} effort={meta.options?.agentModels?.[id]?.effort} />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

// The run list can arrive before the board. Keep navigation available, and
// enrich matching rows with claims and wait reasons as the board catches up.
const ProjectFeed = memo(function ProjectFeed({ meta, board, runs, onOpenRun, open, onToggle }: Pick<PanelProps, "board" | "runs" | "onOpenRun"> & PanelDisclosure & { meta: RunMeta }) {
  const siblings = new Map<string, RunMeta>();
  const active = new Set<string>();
  for (const run of runs) {
    if (!meta.projectId || run.projectId !== meta.projectId || run.id === meta.id) continue;
    siblings.set(run.id, run);
    if (run.status === "running") active.add(run.id);
  }
  for (const [id, conv] of Object.entries(board?.conversations ?? {})) {
    if (id !== meta.id && !siblings.has(id) && (conv.status === "running" || conv.status === "waiting")) active.add(id);
  }
  const mine = board?.conversations[meta.id];
  const notes = board?.notes.slice(-12).reverse() ?? [];
  const title = (id: string) => (id === "all" ? "所有对话" : id === meta.id ? "本对话" : (siblings.get(id)?.title ?? board?.conversations[id]?.title ?? id));
  const blocked = mine?.status === "waiting" && mine.waitingFor;
  if (!active.size && !notes.length && !mine?.claims.length && !blocked) return null;
  return (
    <section className="feed">
      <button className="feed-toggle" aria-expanded={open} onClick={onToggle}>
        <b>项目动态</b>
        <span className="dispatch-mini">
          {blocked
            ? "本对话等待文件释放"
            : active.size
              ? "另有 " + active.size + " 个对话进行中"
              : notes.length
                ? "最近 " + notes.length + " 条消息"
                : "本对话有文件占用"}
        </span>
        <WorkspaceIcon name="right" size={15} />
      </button>
      {open && (
        <div className="feed-body">
          {!!mine?.claims.length && (
            <div className="feed-item">
              <span className="fi-label">本对话占用</span>
              <span className="claims">{mine.claims.map((c) => c.path).join(", ")}</span>
            </div>
          )}
          {blocked && (
            <div className="feed-item waiting">
              正在等待「{title(blocked.conversationId)}」释放 {blocked.paths.join(", ")}
            </div>
          )}
          {[...active].map((id) => {
            const c = board?.conversations[id];
            const waiting = c?.status === "waiting";
            const body = (
              <>
                <span className={"sdot " + (waiting ? "waiting" : "running")} />
                <span className="fi-body">
                  <b>{title(id)}</b>
                  <span className="muted small">
                    {waiting && c.waitingFor ? "等待「" + title(c.waitingFor.conversationId) + "」" : c?.planStep || "进行中"}
                  </span>
                  {!!c?.claims.length && <span className="claims">占用 {c.claims.map((x) => x.path).join(", ")}</span>}
                </span>
              </>
            );
            return siblings.has(id) ? (
              <button className="feed-item" key={id} onClick={() => onOpenRun(id)}>
                {body}
                <WorkspaceIcon name="right" size={14} />
              </button>
            ) : (
              <div key={id} className="feed-item">
                {body}
              </div>
            );
          })}
          {notes.map((n) => (
            <div key={n.id} className={"feed-note " + n.kind}>
              {n.kind === "decision" ? "优先级判定" : "留言"}（{title(n.from)} → {title(n.to)}）{n.text}
            </div>
          ))}
        </div>
      )}
    </section>
  );
});

export function DispatchPanel(props: PanelProps) {
  const { meta, project, model, earlier, running, visible, agents, presets } = props;
  const partial = !!earlier;
  const expansion = useDispatchExpansion(props.scope);
  const { expanded, setExpanded } = expansion;
  return (
    <aside className="panel" aria-label="分工面板">
      <div className="panel-head">
        <h3>分工面板</h3>
      </div>
      <div className="panel-body">
        {project && <WorkGroupCard project={project} meta={meta} agents={agents} running={running} presets={presets} expansion={expansion} onManage={props.onManageGroups} />}
        {(project || meta) && <GroupQuota agents={agents} agentModels={props.agentModels} presets={presets} meta={meta} running={running} quota={props.quota} auth={props.auth} expansion={expansion} />}
        {!meta ? (
          <div className="empty-small pad">开始对话后，这里会显示每个子任务由谁负责、实时进度和组长的审查结论。</div>
        ) : (
          <>
            {partial && (
              <div className="history-scope">
                任务和成员明细仅统计已加载的消息。总用量和总耗时涵盖整个对话。
                <button className="linkbtn" disabled={earlier === "loading"} onClick={props.loadEarlier}>
                  {earlier === "loading" ? "正在加载…" : earlier === "failed" ? "加载失败，点此重试" : "加载更早的消息"}
                </button>
              </div>
            )}
            <DispatchTasks model={model} focusTask={props.focusTask} runId={meta.id} running={running} visible={visible} partial={partial} quota={props.quota} auth={props.auth} expansion={expansion} />
            <div className="card dispatch-extras">
              <Overview
                usage={props.usage}
                meta={meta}
                model={model}
                running={running}
                visible={visible}
                partial={partial}
                events={props.events}
                presets={presets}
                agents={agents}
                quota={props.quota}
                auth={props.auth}
                open={expanded.overview === true}
                onToggle={() => setExpanded("overview", !expanded.overview)}
              />
              <ProjectFeed
                meta={meta}
                board={props.board}
                runs={props.runs}
                onOpenRun={props.onOpenRun}
                open={expanded.feed === true}
                onToggle={() => setExpanded("feed", !expanded.feed)}
              />
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
