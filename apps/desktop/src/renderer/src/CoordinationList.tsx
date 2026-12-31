// 项目统筹 in 控制中心: the coordinating conversation of every project with what the user has to know about it.
// The sidebar does not list these conversations, so nothing may be missing here, former and archived ones included.
import { useState, useSyncExternalStore } from "react";
import type { ActionItem } from "../../shared/actions";
import type { Coordination } from "../../shared/coordination";
import { managedGroup } from "../../shared/groups";
import type { AgentDef, GroupPresets, Project, Quota, RunMeta, Settings } from "../../shared/types";
import { Avatar, STATUS_TEXT, Ticking, cleanError } from "./display";
import { savedUsageLabel, who } from "./derive";
import { ago } from "./ControlCenter";
import { modeNames, modulesOf, releaseLabel } from "./CoordinationPanel";
import { useModelPicker } from "./modelPicker";
import { NEED_ACTION, needText, needsByRun } from "./needs";
import { PERM_INFO } from "./permissions";
import { progress } from "./progress";
import { coordinatorItem } from "./useCoordination";
import { WorkspaceIcon } from "./WorkspaceIcon";

interface Shared {
  runs: RunMeta[];
  /** what waits for the user */
  items: ActionItem[];
  unseen: string[];
  agents: AgentDef[];
  settings: Partial<Settings>;
  quota: Quota;
  presets: GroupPresets | null;
  open: (runId: string) => void;
  jump: (item: ActionItem) => void;
  manage: (projectId: string) => void;
}

const last = (r: RunMeta) => r.endedAt ?? r.lastAt ?? r.startedAt;
const leadOf = (r: RunMeta) => r.managedLead ?? r.turnLead ?? "claude";

function Facts({ run, plan, project, runs, agents, settings, quota, presets }: Shared & { run: RunMeta; plan?: Coordination; project: Project }) {
  const { describe } = useModelPicker({ quota, opts: { codexModel: "", codexEffort: "", ...run.options }, agents, settings });
  const modules = modulesOf(project, runs, plan).filter(m => plan?.modules[m.id]?.scope !== "excluded");
  const count = (test: (m: RunMeta) => boolean) => modules.filter(test).length;
  const working = count(m => m.status === "running");
  const passed = count(m => plan?.modules[m.id]?.verdict === "passed");
  const rework = count(m => plan?.modules[m.id]?.verdict === "rework");
  const permission = run.options?.permission ?? "whitelist";
  const release = plan && releaseLabel(plan);
  const group = managedGroup(presets, agents, leadOf(run), run.options?.groupId, true);
  const usage = savedUsageLabel(run);
  return (
    <div className="coord-facts">
      <span>模块 {modules.length} 个{working > 0 && " · " + working + " 个进行中"}{passed > 0 && " · " + passed + " 个已验收"}</span>
      {rework > 0 && <span data-tone="warn">{rework} 个需返工</span>}
      {release && <span data-tone={plan.release?.stage === "published" ? "ok" : undefined}>{release}</span>}
      {plan && <span>{modeNames[plan.mode]}</span>}
      <span data-tone={permission === "full" ? "warn" : undefined} title={PERM_INFO[permission].tip}>{PERM_INFO[permission].name}</span>
      <span title={[group.lead, ...group.members.map(m => m.id)].map(id => who(id).name).join("、")}>{group.name} · {group.members.length + 1} 人</span>
      <span>{describe(leadOf(run))}</span>
      {usage && <span>{usage}</span>}
    </div>
  );
}

function ProjectChat(props: Shared & { project: Project; plan?: Coordination; run?: RunMeta; old: RunMeta[] }) {
  const { project, plan, run, old, items, unseen, open, jump, manage } = props;
  const now = useSyncExternalStore(progress.subscribe, () => run && progress.get(run.id));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const archive = async (id: string, on: boolean) => {
    setBusy(true);
    setError("");
    try { await window.mao.archiveRun(id, on); }
    catch (e) { setError(cleanError(e)); }
    finally { setBusy(false); }
  };
  const need = run && needsByRun(items.filter(i => i.runId === run.id))[0];
  const running = run?.status === "running";
  const fresh = !!run && unseen.includes(run.id);
  const broken = run && ["failed", "interrupted", "stopped"].includes(run.status);
  const state = !run ? <span>没有进行中的统筹对话</span>
    : run.archivedAt ? <span>已归档，恢复后可以继续</span>
    : need ? <span className="coord-ask" title={needText(need.item, need.alike)}>{needText(need.item, need.alike)}{need.others > 0 && "，另有 " + need.others + " 项"}</span>
    : running ? <><span className="sdot running" /><span>{now?.text ?? STATUS_TEXT.running}</span></>
    : run.quotaPause?.state === "scheduled" ? <span>等待额度恢复后继续</span>
    : fresh && run.status === "done" ? <span className="coord-new">有新结果</span>
    : <span className={broken ? "coord-ask" : undefined}>{STATUS_TEXT[run.status]}</span>;
  return (
    <article className="cc-row" data-project={project.id} aria-label={project.name + " · 项目统筹"}
      data-kind={need?.item.kind ?? (broken ? "failed" : running ? "running" : undefined)}>
      <Avatar who={run ? leadOf(run) : plan?.lead ?? "claude"} size={36} />
      <div className="cc-main">
        <div className="cc-name"><b title={project.folder}>{project.name}</b>{plan?.goal && <span title={plan.goal}>{plan.goal}</span>}</div>
        <div className="cc-state">
          {plan?.paused && <b>已暂停</b>}
          {state}
          {run && !run.archivedAt && <small>{running ? <Ticking since={now?.since ?? run.lastAt ?? run.startedAt} /> : ago(last(run))}</small>}
        </div>
        {run && <Facts {...props} run={run} />}
      </div>
      <div className="cc-side">
        {need && <button className="btn small primary" onClick={() => jump(need.item)}>
          {coordinatorItem(need.item) ? "查看统筹" : need.item.kind === "interrupted" ? "去处理" : NEED_ACTION[need.item.kind]}</button>}
        {run?.archivedAt && <button className="btn small" disabled={busy} onClick={() => void archive(run.id, false)}>恢复</button>}
        <button className="action-minor" data-command="manage" onClick={() => manage(project.id)}>管理</button>
        {run && <button className="action-jump" data-command="open" onClick={() => open(run.id)}>打开对话<WorkspaceIcon name="forward" size={15} /></button>}
      </div>
      {(old.length > 0 || error) && <div className="cc-more">
        {error && <div className="cc-error" role="alert">{error}</div>}
        {old.length > 0 && <details className="coord-old">
          <summary>以前的统筹对话 {old.length} 个</summary>
          <ul>{old.map(r => <li key={r.id}>
            <Avatar who={leadOf(r)} size={22} />
            <span title={r.title}>{r.title} · {who(leadOf(r)).name}</span>
            <small>{r.archivedAt ? "已归档" : STATUS_TEXT[r.status]} · {[ago(last(r)), savedUsageLabel(r)].filter(Boolean).join(" · ")}</small>
            {r.status !== "running" && <button className="action-minor" disabled={busy} onClick={() => void archive(r.id, !r.archivedAt)}>{r.archivedAt ? "恢复" : "归档"}</button>}
            <button className="action-minor" onClick={() => open(r.id)}>打开</button>
          </li>)}</ul>
        </details>}
      </div>}
    </article>
  );
}

export function CoordinationList({ projects, plans, ...shared }: Shared & { projects: Project[]; plans?: Record<string, Coordination> }) {
  const chats = new Map<string, RunMeta[]>();
  for (const r of shared.runs) if (r.coordinator && r.projectId) chats.set(r.projectId, [...(chats.get(r.projectId) ?? []), r]);
  // Projects keep their order, so that nothing moves while the user goes from one to the next.
  const listed = projects.filter(p => chats.has(p.id));
  const others = projects.filter(p => !chats.has(p.id));
  return (
    <section className="coord" aria-label="全部统筹">
      <div className="coord-chats">
        {listed.map(p => {
          const all = chats.get(p.id)!.sort((a, b) => b.startedAt - a.startedAt);
          const plan = plans?.[p.id];
          // Until the plans are read, the latest one is the likely one.
          const run = plans ? all.find(r => r.id === plan?.runId) : all.find(r => !r.archivedAt);
          return <ProjectChat key={p.id} {...shared} project={p} plan={plan} run={run} old={all.filter(r => r !== run)} />;
        })}
      </div>
      {others.length > 0 && <div className="coord-start">
        <p className="coord-hint">为其他项目建立统筹</p>
        <div className="cc-idle">{others.map(p => <button key={p.id} title={p.folder} onClick={() => shared.manage(p.id)}>
          <b>{p.name}</b><WorkspaceIcon name="plus" size={14} />
        </button>)}</div>
      </div>}
    </section>
  );
}
