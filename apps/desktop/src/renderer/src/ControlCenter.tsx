import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { filterActions, type ActionItem, type ActionResult } from "../../shared/actions";
import { latestSuggestions } from "../../shared/suggestions";
import type { HandoffState } from "../../shared/handoff";
import type { AgentDef, Board, GroupPresets, Project, Quota, RunMeta, Settings, WorkGroup } from "../../shared/types";
import { Avatar, STATUS_TEXT, Ticking, cleanError } from "./display";
import { who } from "./derive";
import { progress } from "./progress";
import { NEED_ACTION, needText, needsByRun, taskLabel, type Need } from "./needs";
import { WorkspaceIcon } from "./WorkspaceIcon";
import { ActionCenter } from "./ActionCenter";
import { Field, Reply } from "./ControlReply";
import { coordinatorItem, type CoordinationState } from "./useCoordination";
import { CoordinationPanel, ExecutionHistory } from "./CoordinationPanel";
import { CoordinationList } from "./CoordinationList";
import { EfficiencyView } from "./EfficiencyView";
import { ProjectFolders } from "./ProjectFolders";
import "./control.css";

const api = window.mao;

/** What the user typed for several projects at once. It survives a look into a conversation, until the account changes. */
let kept = { account: "", text: "", to: [] as string[] };

const tabs = { overview: "项目总览", coordination: "项目统筹", actions: "待我处理", history: "执行记录", efficiency: "效率与预算", folders: "项目文件夹" };
export interface ControlPage {
  tab: keyof typeof tabs;
  focusRun?: string;
  focusProject?: string;
  entry?: number;
}

export interface ControlProps {
  page: ControlPage;
  navigate: (page: ControlPage) => void;
  coordination: CoordinationState;
  initialProject?: string;
  error: string;
  account: string;
  handoffs?: HandoffState;
  projects: Project[];
  runs: RunMeta[];
  boards: Record<string, Board>;
  items: ActionItem[];
  unseen: string[];
  agents: AgentDef[];
  settings: Partial<Settings>;
  quota: Quota;
  presets: GroupPresets | null;
  /** the lead of a conversation takes messages in the middle of a turn */
  takesSteering: (run: RunMeta) => boolean;
  reply: (text: string, runId: string) => ReactNode;
  groups: WorkGroup[];
  preferredGroup: string;
  manageGroups: () => void;
  start: (text: string, project: Project, groupId: string) => Promise<unknown>;
  seen: (runId: string) => void;
  open: (runId: string) => void;
  jump: (item: ActionItem) => void;
  newProject: () => void;
  close: () => void;
}

/** The lead's last reply, read when the user asks for it. */
function LastReply({ run, render, steer, done }: { run: RunMeta; render: ControlProps["reply"]; steer: boolean; done: () => void }) {
  const [last, setLast] = useState<{ text: string; suggestions: string[] }>();
  const [error, setError] = useState("");
  useEffect(() => {
    let gone = false;
    api.getRun(run.id).then(page => {
      if (gone) return;
      const events = page?.events ?? [];
      setLast({ text: events.filter(e => e.k === "text").at(-1)?.text ?? "", suggestions: latestSuggestions(events)?.items ?? [] });
    }, e => { if (!gone) setError(cleanError(e)); });
    return () => { gone = true; };
  }, [run.id, run.lastAt]);
  if (error) return <div className="cc-error" role="alert">读取回复失败：{error}</div>;
  if (!last) return <p className="cc-note">正在读取回复…</p>;
  return (
    <>
      {last.text ? <div className="cc-result">{render(last.text, run.id)}</div> : <p className="cc-note">这一轮没有文字回复，打开对话可以查看经过。</p>}
      <Reply run={run} steer={steer} suggestions={last.suggestions} placeholder="接着安排下一步" done={done} />
    </>
  );
}

function Row({ kind, project, title, icon, children, side, more }: {
  icon?: ReactNode; kind: string; project: string; title: string; children: ReactNode; side: ReactNode; more?: ReactNode;
}) {
  return (
    <article className="cc-row" data-kind={kind} aria-label={project + " · " + title}>
      {icon}
      <div className="cc-main">
        <div className="cc-name"><b title={project}>{project}</b><span title={title}>{title}</span></div>
        <div className="cc-state">{children}</div>
      </div>
      <div className="cc-side">{side}</div>
      {more && <div className="cc-more">{more}</div>}
    </article>
  );
}

function RunningRow({ run, project, waitingFor, steer, open }: {
  run: RunMeta; project: string; waitingFor?: string; steer: boolean; open: () => void;
}) {
  const now = useSyncExternalStore(progress.subscribe, () => progress.get(run.id));
  const [replying, setReplying] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [note, setNote] = useState("");
  const members = now?.members.length ? now.members : [run.turnLead ?? run.managedLead ?? "claude"];
  const stop = async () => {
    setStopping(true);
    try { await api.stopRun(run.id); }
    catch (e) { setNote(cleanError(e)); setStopping(false); }
  };
  return (
    <Row kind={waitingFor ? "waiting" : "running"} project={project} title={run.title}
      side={<>
        <span className="cc-members">{members.map(id => <Avatar key={id} who={id} size={22} />)}</span>
        <span className="cc-time"><Ticking since={now?.since ?? run.lastAt ?? run.startedAt} /></span>
        <button className="action-minor" aria-expanded={replying} onClick={() => { setReplying(!replying); setNote(""); }}>补充</button>
        <button className="action-minor" data-command="stop" disabled={stopping} onClick={() => void stop()}>{stopping ? "正在停止" : "停止"}</button>
        <button className="action-jump" onClick={open}>打开<WorkspaceIcon name="forward" size={15} /></button>
      </>}
      more={replying && <Reply run={run} steer={steer} placeholder={steer ? "补充需求，组长做完当前这一步后接收" : "本轮结束后交给组长处理"}
        done={() => { setReplying(false); setNote(steer ? "补充已送达，组长做完当前这一步后接收" : "已排队，本轮结束后处理"); }} />}>
      <span className="sdot running" />
      <span>{waitingFor ? "等待「" + waitingFor + "」用完文件" : now?.text ?? STATUS_TEXT.running}</span>
      {note && <span className="cc-note" role="status">{note}</span>}
    </Row>
  );
}

/** Picks up one interrupted task. It asks again when files changed since the interruption. */
function useResume(item: ActionItem) {
  const [busy, setBusy] = useState(false);
  const [warning, setWarning] = useState<ActionResult>();
  const [error, setError] = useState("");
  const resume = async () => {
    setBusy(true);
    setError("");
    try {
      const result = await api.handleAction(item.runId, item.key, "resume", warning?.ticket);
      setWarning(result?.warning ? result : undefined);
    } catch (e) { setError(cleanError(e)); }
    finally { setBusy(false); }
  };
  return {
    button: <button className="btn small primary" data-command="resume" disabled={busy} onClick={() => void resume()}>
      {busy ? "正在继续" : warning ? "确认按新版本继续" : "继续任务"}
    </button>,
    note: (error || warning) && <div className="cc-error" role="alert">{error || warning!.warning}
      {!error && !!warning?.changed?.length && <div>{warning.changed.join("、")}</div>}</div>,
  };
}

/** One of several things a conversation waits for. */
function NeedLine({ item, jump }: { item: ActionItem; jump: () => void }) {
  const { button, note } = useResume(item);
  const task = item.kind !== "question" && item.kind !== "approval" && item.title;
  return (
    <li>
      <div><b>{needText(item)}</b>{task && <span title={task}>{taskLabel(task)}</span>}</div>
      {item.kind === "interrupted" ? button : <button className="btn small" onClick={jump}>{NEED_ACTION[item.kind]}</button>}
      {note}
    </li>
  );
}

function PendingRow({ need, items, run, project, jump }: {
  need: Need; items: ActionItem[]; run?: RunMeta; project: string; jump: (item: ActionItem) => void;
}) {
  const { item, alike, others, blocked } = need;
  const [open, setOpen] = useState(false);
  const { button, note } = useResume(item);
  const several = items.length > 1;
  const answer = !several && item.kind === "question" && !!run && run.status !== "running";
  // Only something to look at.
  const calm = ["conflict", "stall", "failed", "verification"].includes(item.kind) || item.quotaPause?.state === "scheduled";
  const text = needText(item, alike);
  const icon = coordinatorItem(item) ? "control" : item.kind === "approval" ? "permissions" : item.kind === "verification" ? "verify" : item.kind;
  const look = "btn small" + (calm || open ? "" : " primary");
  return (
    <Row kind={item.kind} project={project} title={item.thread} icon={<span className="action-glyph"><WorkspaceIcon name={icon} size={20} /></span>}
      side={<>
        {blocked > 0 && <span className="action-blocked">阻塞 {blocked} 项</span>}
        {(several || answer || item.kind === "interrupted") && <button className="action-minor" onClick={() => jump({ ...item, taskId: undefined, seq: 0 })}>打开对话</button>}
        {several ? <button className={look} aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "收起" : "处理 " + items.length + " 项"}</button>
          : answer ? <button className={look} aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "收起" : "直接回复"}</button>
          : item.kind === "interrupted" ? button
          : <button className={look} onClick={() => jump(item)}>{coordinatorItem(item) ? "查看统筹" : NEED_ACTION[item.kind]}</button>}
      </>}
      more={several ? open && <ul className="cc-needs">{items.map(i => <NeedLine key={i.key} item={i} jump={() => jump(i)} />)}</ul>
        : answer ? open && <Reply run={run} steer={false} placeholder="回复组长" done={() => setOpen(false)} />
        : note}>
      <span className="cc-need" title={text}>{text}</span>
      {others > 0 && <span className="cc-others">另有 {others} 项</span>}
      <span className="cc-since">{ago(item.since)}</span>
    </Row>
  );
}

function ResultRow({ run, project, render, steer, seen, open, dismiss }: {
  run: RunMeta; project: string; render: ControlProps["reply"]; steer: boolean; seen: () => void; open: () => void; dismiss: () => void;
}) {
  const [reading, setReading] = useState(false);
  const ended = run.endedAt ?? run.lastAt ?? run.startedAt;
  return (
    <Row kind="result" project={project} title={run.title}
      side={<>
        <button className="action-minor" onClick={dismiss}>知道了</button>
        <button className="action-minor" aria-expanded={reading} onClick={() => { if (!reading) seen(); setReading(!reading); }}>{reading ? "收起" : "看结果"}</button>
        <button className="action-jump" onClick={open}>打开<WorkspaceIcon name="forward" size={15} /></button>
      </>}
      more={reading && <LastReply run={run} render={render} steer={steer} done={dismiss} />}>
      <WorkspaceIcon name={run.status === "done" ? "check" : "failed"} size={14} />
      <span>{run.status === "done" ? "已完成" : run.status === "stopped" ? "已停止" : "没有完成"} · {ago(ended)}</span>
    </Row>
  );
}

export function ago(t: number, now = Date.now()) {
  const min = Math.floor((now - t) / 60_000);
  return min < 1 ? "刚刚" : min < 60 ? min + " 分钟前" : min < 1440 ? Math.floor(min / 60) + " 小时前" : Math.floor(min / 1440) + " 天前";
}

/** One task for as many projects as are ticked. Each gets a conversation of its own. */
function Assign({ projects, account, start, groups, preferredGroup, manageGroups, wanted, used }:
  Pick<ControlProps, "projects" | "account" | "start" | "groups" | "preferredGroup" | "manageGroups"> & { wanted?: { id?: string }; used: () => void }) {
  if (kept.account !== account) kept = { account, text: "", to: [] };
  const [text, setText] = useState(kept.text);
  const [to, setTo] = useState(kept.to);
  const [picked, setPicked] = useState<string>();
  const group = groups.find(g => g.id === (picked ?? preferredGroup));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  useEffect(() => { kept = { account, text, to }; }, [account, text, to]);
  const box = useRef<HTMLElement>(null);
  // The user asked for the field, with a project or without one.
  useEffect(() => {
    if (!wanted) return;
    if (wanted.id) setTo([wanted.id]);
    box.current?.scrollIntoView({ block: "nearest" });
    box.current?.querySelector("textarea")?.focus();
  }, [wanted]);
  const chosen = projects.filter(p => to.includes(p.id));
  const send = async () => {
    const task = text.trim();
    if (busy || !task || !chosen.length || !group) return;
    setBusy(true);
    setNote("");
    setErrors([]);
    const results = await Promise.allSettled(chosen.map(p => start(task, p, group.id)));
    const failed = chosen.filter((_, i) => results[i].status === "rejected");
    setErrors(results.flatMap((r, i) => r.status === "rejected" ? [chosen[i].name + "：" + cleanError(r.reason)] : []));
    if (failed.length < chosen.length) setNote("已派给 " + (chosen.length - failed.length) + " 个项目");
    // Only what did not start stays, so sending again cannot start anything twice.
    setTo(failed.map(p => p.id));
    if (!failed.length) setText("");
    setBusy(false);
  };
  return (
    <section className="cc-assign" ref={box} id="cc-assign" aria-label="派新任务" onFocus={used}>
      <Field value={text} onChange={t => { setText(t); setNote(""); }} onSend={() => void send()} label="新任务" placeholder="写一项任务，再选择派给哪些项目" />
      <div className="cc-targets" role="group" aria-label="派给哪些项目">
        {projects.map(p => <button key={p.id} aria-pressed={to.includes(p.id)} title={p.folder}
          onClick={() => setTo(ids => ids.includes(p.id) ? ids.filter(id => id !== p.id) : [...ids, p.id])}>{p.name}</button>)}
      </div>
      <div className="cc-send">
        {groups.length ? <label>工作组
          <select aria-label="派工工作组" value={group?.id ?? ""} disabled={busy} onChange={e => setPicked(e.target.value)}>
            <option disabled value="">请选择工作组</option>
            {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
        </label> : <button className="linkbtn" onClick={manageGroups}>先创建工作组</button>}
        <span role="status">{note || (chosen.length > 1 ? "每个项目各开一个新对话，同时开始" : "")}</span>
        <button className="btn small primary" disabled={busy || !text.trim() || !chosen.length || !group} onClick={() => void send()}>
          {busy ? "正在派出" : chosen.length > 1 ? "派给 " + chosen.length + " 个项目" : "派出任务"}
        </button>
      </div>
      {errors.length > 0 && <div className="cc-error" role="alert">{errors.map(e => <div key={e}>{e}</div>)}</div>}
    </section>
  );
}

/** Who could take more work. Those at work are on the rows below. */
function Free({ agents, running }: { agents: AgentDef[]; running: RunMeta[] }) {
  // One string, so that a step without a change of members draws nothing.
  const busy = useSyncExternalStore(progress.subscribe, () => running.map(r => (progress.get(r.id)?.members.join() || r.turnLead || r.managedLead || "claude")).join()).split(",");
  const free = ["claude", ...agents.filter(a => a.enabled && a.id !== "claude").map(a => a.id)].filter(id => !busy.includes(id));
  if (!free.length) return null;
  const names = free.map(id => who(id).name).join("、");
  return <span className="cc-free" title={names} aria-label={"空闲成员：" + names}>空闲
    <span className="cc-members">{free.map(id => <Avatar key={id} who={id} size={20} />)}</span></span>;
}

export function ControlCenter(props: ControlProps) {
  const { projects, runs, items, unseen, close, page, navigate, coordination } = props;
  const [selection, select] = useState(props.initialProject);
  const sheet = useRef<HTMLElement>(null);
  useEffect(() => { if (!page.focusRun) sheet.current?.scrollTo(0, 0); }, [page]);
  /** The coordination of one project. Without a project the tab lists all of them. */
  const manage = (id: string) => { select(id); navigate({ tab: "coordination", focusProject: id }); };
  const jump = (item: ActionItem) => {
    if (!coordinatorItem(item)) return props.jump(item);
    if (item.projectId) manage(item.projectId);
  };
  const [wanted, setWanted] = useState<{ id?: string }>();
  const [assigning, setAssigning] = useState(kept.account === props.account && !!(kept.text || kept.to.length));
  const assign = (id?: string) => { setAssigning(true); setWanted({ id }); };
  /** Results read here stay in the list until the user is done with them. */
  const [reading, setReading] = useState<string[]>([]);
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => tick(n => n + 1), 30_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    const back = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) close(); };
    window.addEventListener("keydown", back);
    return () => window.removeEventListener("keydown", back);
  }, [close]);
  const names = useMemo(() => new Map(projects.map(p => [p.id, p.name])), [projects]);
  const byId = useMemo(() => new Map(runs.map(r => [r.id, r])), [runs]);
  const last = useMemo(() => {
    const times = new Map<string, number>();
    for (const r of runs) if (r.projectId) times.set(r.projectId, Math.max(times.get(r.projectId) ?? 0, r.lastAt ?? r.startedAt));
    return times;
  }, [runs]);
  const recent = useMemo(() => [...projects].sort((a, b) => (last.get(b.id) ?? b.createdAt) - (last.get(a.id) ?? a.createdAt)), [projects, last]);
  const coordinated = runs.some(r => r.coordinator && projects.some(p => p.id === r.projectId));
  const selected = projects.find(p => p.id === (page.tab === "coordination" && page.focusProject || selection)) ?? recent[0];
  const listed = page.tab === "coordination" && coordinated && !page.focusProject;
  useEffect(() => {
    if (page.tab !== "coordination" || listed || !selected) return;
    if (selected.id !== selection) select(selected.id);
    // The first coordinator set up here must not turn the page into the list.
    if (page.focusProject !== selected.id) navigate({ tab: "coordination", focusProject: selected.id });
  }, [selected, selection, page.tab, page.focusProject, listed]);
  const pending = useMemo(() => filterActions(items, {}, names), [items, names]);
  // A lead at work picks up its interrupted tasks by itself, so these do not wait for the user.
  const waiting = pending.filter(a => a.kind !== "interrupted" || byId.get(a.runId)?.status !== "running");
  const needs = needsByRun(waiting);
  const asked = new Set(waiting.map(a => a.runId));
  const known = (r: RunMeta) => !r.archivedAt && names.has(r.projectId ?? "");
  const running = runs.filter(r => r.status === "running" && known(r)).sort((a, b) => a.startedAt - b.startedAt);
  const results = runs.filter(r => r.status !== "running" && r.status !== "waiting" && known(r) && !asked.has(r.id) && (unseen.includes(r.id) || reading.includes(r.id)))
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
  const active = new Set([...waiting, ...running, ...results].map(x => x.projectId));
  const idle = recent.filter(p => !active.has(p.id));
  const name = (id?: string) => names.get(id ?? "") ?? "未归类";
  const waitingFor = (r: RunMeta) => {
    const board = props.boards[r.projectId ?? ""];
    const own = board?.conversations[r.id];
    if (own?.status !== "waiting") return undefined;
    return board!.conversations[own.waitingFor?.conversationId ?? ""]?.title ?? "其他对话";
  };
  const dismiss = (id: string) => { props.seen(id); setReading(list => list.filter(x => x !== id)); };
  return (
    <main ref={sheet} className="action-center control-center" aria-label="控制中心">
      <div className="action-content">
        <header className="action-heading">
          <div>
            <h1>控制中心</h1>
          </div>
          <div className="cc-head">
            {page.tab === "overview" && projects.length > 0 && active.size > 0 && <button className="btn small" data-command="assign" aria-expanded={assigning} aria-controls="cc-assign"
              onClick={() => assigning ? setAssigning(false) : assign()}><WorkspaceIcon name="plus" size={14} />派新任务</button>}
            <button className="action-back" onClick={close}>返回工作区 <kbd>Esc</kbd></button>
          </div>
        </header>
        <nav className="cc-tabs" aria-label="控制中心页面">
          {(Object.keys(tabs) as ControlPage["tab"][]).map(tab =>
            <button key={tab} data-tab={tab} aria-current={page.tab === tab ? "page" : undefined} onClick={() => navigate({ tab })}>
              {tabs[tab]}{tab === "folders" && props.handoffs?.jobs.some(j => j.status === "offered" && j.target === props.handoffs?.devices.find(d => d.current)?.id) && <span>1</span>}{tab === "actions" && !!pending.length && <span>{pending.length}</span>}
            </button>)}
        </nav>
        {coordination.error && <div role="alert" className="action-warning">无法读取统筹记录 · {coordination.error}
          <button className="btn small" onClick={coordination.refresh}>重新加载</button>
        </div>}
        {page.tab === "efficiency" && <EfficiencyView projects={projects} />}
        {page.tab === "folders" && <ProjectFolders projects={recent} runs={runs} devices={props.handoffs} agents={props.agents} focus={page.focusProject} />}
        {page.tab === "actions" && <ActionCenter key={page.entry} account={props.account} focusRun={page.focusRun} items={items}
          projects={projects} error={props.error} jump={jump} runs={byId} takesSteering={props.takesSteering} />}
        {listed && <CoordinationList projects={projects} runs={runs} plans={coordination.plans} items={waiting} unseen={unseen} agents={props.agents}
          settings={props.settings} quota={props.quota} presets={props.presets} open={props.open} jump={jump} manage={manage} />}
        {page.tab === "coordination" && !listed && (selected
          ? <CoordinationPanel project={selected} select={manage} settings={props.settings} quota={props.quota} presets={props.presets} manageGroups={props.manageGroups}
              back={coordinated ? () => navigate({ tab: "coordination" }) : undefined} projects={recent} runs={runs} agents={props.agents}
              coordination={coordination} open={props.open} history={() => navigate({ tab: "history" })} />
          : <div className="action-empty"><h2>先建一个项目，再指定统筹负责人</h2>
              <button className="btn small primary" onClick={props.newProject}>新项目</button></div>)}
        {page.tab === "history" && <ExecutionHistory plans={coordination.plans} projects={projects}
          runs={byId} open={props.open} initialProject={selection} />}
        {page.tab === "overview" && <>
          {projects.length > 0 ? (assigning || !active.size) && <Assign projects={recent} account={props.account} start={props.start} groups={props.groups} preferredGroup={props.preferredGroup} manageGroups={props.manageGroups} wanted={wanted} used={() => setAssigning(true)} />
            : <div className="action-empty"><WorkspaceIcon name="folder" size={38} /><h2>先建一个项目，再从这里派任务</h2>
              <button className="btn small primary" onClick={props.newProject}>新项目</button></div>}
          {projects.length > 0 && <section className="cc-group cc-lead" data-group="pending">
            <h2 aria-live="polite">{needs.length ? <>{needs.length} 个对话等你处理</> : <><WorkspaceIcon name="check" size={20} />没有等你处理的事</>}
              {needs.length > 0 && <button className="action-minor" onClick={() => navigate({ tab: "actions" })}>查看全部</button>}</h2>
            {needs.map(n => <PendingRow key={n.runId + ":" + (coordinatorItem(n.item) ? "coordination" : "")} need={n} run={byId.get(n.runId)} project={name(n.item.projectId)} jump={jump}
              items={waiting.filter(a => a.runId === n.runId && coordinatorItem(a) === coordinatorItem(n.item))} />)}
          </section>}
          {running.length > 0 && <section className="cc-group" data-group="running">
            <h2>正在推进<span>{running.length}</span><Free agents={props.agents} running={running} /></h2>
            {running.map(r => <RunningRow key={r.id} run={r} project={name(r.projectId)} waitingFor={waitingFor(r)}
              steer={props.takesSteering(r)} open={() => props.open(r.id)} />)}
          </section>}
          {results.length > 0 && <section className="cc-group" data-group="results">
            <h2>新结果<span>{results.length}</span></h2>
            {results.map(r => <ResultRow key={r.id} run={r} project={name(r.projectId)} render={props.reply} steer={props.takesSteering(r)}
              seen={() => { setReading(list => [...list, r.id]); props.seen(r.id); }} open={() => props.open(r.id)} dismiss={() => dismiss(r.id)} />)}
          </section>}
          {idle.length > 0 && <details className="cc-rest" data-group="idle">
            <summary><WorkspaceIcon name="right" size={14} />{active.size ? "其他 " + idle.length + " 个项目" : idle.length + " 个项目"}<small>目前没有进展中的工作</small></summary>
            <div className="cc-idle">
              {idle.map(p => <button key={p.id} title={"给「" + p.name + "」派任务"} onClick={() => assign(p.id)}>
                <b>{p.name}</b><small>{last.has(p.id) ? ago(last.get(p.id)!) : "还没有对话"}</small><WorkspaceIcon name="plus" size={14} />
              </button>)}
            </div>
          </details>}
        </>}
      </div>
    </main>
  );
}
