import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { actionLabels, filterActions, type ActionItem } from "../../shared/actions";
import { latestSuggestions } from "../../shared/suggestions";
import type { AgentDef, Board, Project, RunMeta, WorkGroup } from "../../shared/types";
import { Avatar, PresenceAvatar, STATUS_TEXT, Ticking, cleanError } from "./display";
import { who } from "./derive";
import { progress } from "./progress";
import { WorkspaceIcon } from "./WorkspaceIcon";
import { ActionCenter } from "./ActionCenter";
import { Field, Reply } from "./ControlReply";
import { coordinatorItem, type CoordinationState } from "./useCoordination";
import { CoordinationPanel, ExecutionHistory } from "./CoordinationPanel";
import { EfficiencyView } from "./EfficiencyView";
import "./control.css";

const api = window.mao;

/** What the user typed for several projects at once. It survives a look into a conversation, until the account changes. */
let kept = { account: "", text: "", to: [] as string[] };

const tabs = { overview: "项目总览", coordination: "项目统筹", actions: "待我处理", history: "执行记录", efficiency: "效率与预算" };
export interface ControlPage {
  tab: keyof typeof tabs;
  focusRun?: string;
  entry?: number;
}

export interface ControlProps {
  page: ControlPage;
  navigate: (page: ControlPage) => void;
  coordination: CoordinationState;
  initialProject?: string;
  error: string;
  account: string;
  projects: Project[];
  runs: RunMeta[];
  boards: Record<string, Board>;
  items: ActionItem[];
  unseen: string[];
  agents: AgentDef[];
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

function Row({ kind, project, title, children, side, more }: {
  kind: string; project: string; title: string; children: ReactNode; side: ReactNode; more?: ReactNode;
}) {
  return (
    <article className="cc-row" data-kind={kind} aria-label={project + " · " + title}>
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

function PendingRow({ item, run, project, jump }: { item: ActionItem; run?: RunMeta; project: string; jump: () => void }) {
  const [replying, setReplying] = useState(false);
  const answer = item.kind === "question" && !!run && run.status !== "running";
  return (
    <Row kind={item.kind} project={project} title={item.thread}
      side={<>
        {item.blocked > 0 && <span className="action-blocked">阻塞 {item.blocked} 项</span>}
        {answer && <button className="action-minor" aria-expanded={replying} onClick={() => setReplying(!replying)}>直接回复</button>}
        <button className="action-jump" onClick={jump}>去处理<WorkspaceIcon name="forward" size={15} /></button>
      </>}
      more={replying && run && <Reply run={run} steer={false} placeholder="回复组长" done={() => setReplying(false)} />}>
      <b>{coordinatorItem(item) ? "项目统筹" : actionLabels[item.kind]}</b><span title={item.title}>{item.title}</span>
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
function Assign({ projects, account, start, groups, preferredGroup, manageGroups, wanted }:
  Pick<ControlProps, "projects" | "account" | "start" | "groups" | "preferredGroup" | "manageGroups"> & { wanted?: { id: string } }) {
  if (kept.account !== account) kept = { account, text: "", to: [] };
  const [text, setText] = useState(kept.text);
  const [to, setTo] = useState(kept.to);
  const [picked, setPicked] = useState<string>();
  const group = groups.find(g => g.id === (picked ?? preferredGroup));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const box = useRef<HTMLElement>(null);
  useEffect(() => { kept = { account, text, to }; }, [account, text, to]);
  useEffect(() => {
    if (!wanted) return;
    setTo([wanted.id]);
    setOpen(true);
    box.current?.scrollIntoView({ block: "nearest" });
    box.current?.querySelector("textarea")?.focus();
  }, [wanted]);
  const [open, setOpen] = useState(!!kept.text || kept.to.length > 0);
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
    <section className="cc-assign" ref={box} aria-label="派新任务" onFocus={() => setOpen(true)}>
      <Field value={text} onChange={t => { setText(t); setNote(""); }} onSend={() => void send()} label="新任务" placeholder="写一项任务，再选择派给哪些项目" />
      {open && <><div className="cc-targets" role="group" aria-label="派给哪些项目">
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
      </div></>}
      {errors.length > 0 && <div className="cc-error" role="alert">{errors.map(e => <div key={e}>{e}</div>)}</div>}
    </section>
  );
}

/** Who is busy, and where. */
function Team({ agents, running, names }: { agents: AgentDef[]; running: RunMeta[]; names: Map<string, string> }) {
  // One string, so that a step without a change of members draws nothing.
  const work = useSyncExternalStore(progress.subscribe, () => running.map(r => (progress.get(r.id)?.members.join() || r.turnLead || "claude")).join("|")).split("|");
  const team = ["claude", ...agents.filter(a => a.enabled && a.id !== "claude").map(a => a.id)];
  return (
    <ul className="cc-team" aria-label="成员在忙什么">
      {team.map(id => {
        const places = [...new Set(running.filter((_, i) => work[i]?.split(",").includes(id)).map(r => names.get(r.projectId ?? "") ?? "未归类"))];
        return (
          <li key={id} data-busy={places.length > 0} title={places.join("、") || undefined}>
            <PresenceAvatar who={id} size={30} />
            <span><b>{who(id).name}</b><small>{places.length > 1 ? places.length + " 个项目" : places[0] ?? "空闲"}</small></span>
          </li>
        );
      })}
    </ul>
  );
}

export function ControlCenter(props: ControlProps) {
  const { projects, runs, items, unseen, close, page, navigate, coordination } = props;
  const [selection, select] = useState(props.initialProject);
  const sheet = useRef<HTMLElement>(null);
  useEffect(() => { if (!page.focusRun) sheet.current?.scrollTo(0, 0); }, [page]);
  const jump = (item: ActionItem) => {
    if (!coordinatorItem(item)) return props.jump(item);
    select(item.projectId);
    navigate({ tab: "coordination" });
  };
  const [wanted, setWanted] = useState<{ id: string }>();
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
  const selected = projects.find(p => p.id === selection) ?? recent[0];
  useEffect(() => {
    if (page.tab === "coordination" && selected && selected.id !== selection) select(selected.id);
  }, [selected, selection, page.tab]);
  const pending = useMemo(() => filterActions(items, {}, names), [items, names]);
  const asked = new Set(pending.map(a => a.runId));
  const known = (r: RunMeta) => !r.archivedAt && names.has(r.projectId ?? "");
  const running = runs.filter(r => r.status === "running" && known(r)).sort((a, b) => a.startedAt - b.startedAt);
  const results = runs.filter(r => r.status !== "running" && r.status !== "waiting" && known(r) && !asked.has(r.id) && (unseen.includes(r.id) || reading.includes(r.id)))
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
  const active = new Set([...pending, ...running, ...results].map(x => x.projectId));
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
            <p aria-live="polite">{active.size
              ? [pending.length && pending.length + " 项等你处理", running.length && running.length + " 个对话在推进", results.length && results.length + " 个新结果"].filter(Boolean).join(" · ")
              : "目前没有正在推进的项目"}</p>
          </div>
          <button className="action-back" onClick={close}>返回工作区 <kbd>Esc</kbd></button>
        </header>
        <nav className="cc-tabs" aria-label="控制中心页面">
          {(Object.keys(tabs) as ControlPage["tab"][]).map(tab =>
            <button key={tab} data-tab={tab} aria-current={page.tab === tab ? "page" : undefined} onClick={() => navigate({ tab })}>
              {tabs[tab]}{tab === "actions" && !!pending.length && <span>{pending.length}</span>}
            </button>)}
        </nav>
        {coordination.error && <div role="alert" className="action-warning">无法读取统筹记录 · {coordination.error}
          <button className="btn small" onClick={coordination.refresh}>重新加载</button>
        </div>}
        {page.tab === "efficiency" && <EfficiencyView projects={projects} />}
        {page.tab === "actions" && <ActionCenter key={page.entry} account={props.account} focusRun={page.focusRun} items={items}
          projects={projects} error={props.error} jump={jump} runs={byId} takesSteering={props.takesSteering} />}
        {page.tab === "coordination" && (selected
          ? <CoordinationPanel project={selected} select={select} projects={recent} runs={runs} agents={props.agents}
              coordination={coordination} open={props.open} history={() => navigate({ tab: "history" })} />
          : <div className="action-empty"><h2>先建一个项目，再指定统筹负责人</h2>
              <button className="btn small primary" onClick={props.newProject}>新项目</button></div>)}
        {page.tab === "history" && <ExecutionHistory plans={coordination.plans} projects={projects}
          runs={byId} open={props.open} initialProject={selection} />}
        {page.tab === "overview" && <>
          {projects.length > 0 ? <Assign projects={recent} account={props.account} start={props.start} groups={props.groups} preferredGroup={props.preferredGroup} manageGroups={props.manageGroups} wanted={wanted} />
            : <div className="action-empty"><WorkspaceIcon name="folder" size={38} /><h2>先建一个项目，再从这里派任务</h2>
              <button className="btn small primary" onClick={props.newProject}>新项目</button></div>}
          {projects.length > 0 && <Team agents={props.agents} running={running} names={names} />}
          {pending.length > 0 && <section className="cc-group" data-group="pending">
            <h2>等你处理<span>{pending.length}</span><button className="action-minor" onClick={() => navigate({ tab: "actions" })}>查看全部</button></h2>
            {pending.map(a => <PendingRow key={a.runId + ":" + a.key} item={a} run={byId.get(a.runId)} project={name(a.projectId)} jump={() => jump(a)} />)}
          </section>}
          {running.length > 0 && <section className="cc-group" data-group="running">
            <h2>正在推进<span>{running.length}</span></h2>
            {running.map(r => <RunningRow key={r.id} run={r} project={name(r.projectId)} waitingFor={waitingFor(r)}
              steer={props.takesSteering(r)} open={() => props.open(r.id)} />)}
          </section>}
          {results.length > 0 && <section className="cc-group" data-group="results">
            <h2>新结果<span>{results.length}</span></h2>
            {results.map(r => <ResultRow key={r.id} run={r} project={name(r.projectId)} render={props.reply} steer={props.takesSteering(r)}
              seen={() => { setReading(list => [...list, r.id]); props.seen(r.id); }} open={() => props.open(r.id)} dismiss={() => dismiss(r.id)} />)}
          </section>}
          {idle.length > 0 && <section className="cc-group" data-group="idle">
            <h2>空闲项目<span>{idle.length}</span></h2>
            <div className="cc-idle">
              {idle.map(p => <button key={p.id} title={"给「" + p.name + "」派任务"} onClick={() => setWanted({ id: p.id })}>
                <b>{p.name}</b><small>{last.has(p.id) ? ago(last.get(p.id)!) : "还没有对话"}</small><WorkspaceIcon name="plus" size={14} />
              </button>)}
            </div>
          </section>}
        </>}
      </div>
    </main>
  );
}
