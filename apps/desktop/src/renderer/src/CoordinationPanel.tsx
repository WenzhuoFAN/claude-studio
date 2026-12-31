import { useEffect, useMemo, useRef, useState } from "react";
import { PERMISSIONS, type AgentDef, type GroupPresets, type Permission, type Project, type Quota, type RunMeta, type RunOptions, type Settings } from "../../shared/types";
import type { Coordination, CoordinationCommand, CoordinationMode, ModulePlan, ModuleScope, ReleaseChoice } from "../../shared/coordination";
import { leadChoices, managedGroup, newGroupId, savedGroups } from "../../shared/groups";
import { DEFAULT_OPTS } from "../../shared/models";
import { cleanError, PresenceAvatar, STATUS_TEXT } from "./display";
import { who } from "./derive";
import type { CoordinationState } from "./useCoordination";
import { WorkspaceIcon } from "./WorkspaceIcon";
import { ResumeControls } from "./QuotaResume";
import { useModelPicker } from "./modelPicker";
import { FULL_CONFIRM, PERM_INFO } from "./permissions";
import "./coordination.css";

export const modeNames = { assist: "协调", managed: "自主管理", auto: "全自动" };
const descriptions = {
  assist: "跟进已有对话、分派任务、独立验收和安排返工。由你决定发布范围并执行合并、推送和发布。",
  managed: "可新建模块、规划版本、合并和推送候选分支。正式发布和更新本机前需要你确认。",
  auto: "验证通过后，可向绑定的仓库推送、合并并正式发布。获准的本机更新会等工作室全部任务结束后安装。",
};
/** options: for the conversation that exists already, before the command. */
type Submit = (command?: CoordinationCommand, options?: RunOptions) => Promise<boolean>;
type PanelProps = {
  project: Project; projects: Project[]; select: (id: string) => void; runs: RunMeta[]; agents: AgentDef[];
  coordination: CoordinationState; settings: Partial<Settings>; quota: Quota; presets: GroupPresets | null;
  manageGroups: () => void; open: (id: string) => void; history: () => void;
  /** back to all coordinating conversations, once there are any */
  back?: () => void;
};
/** The conversations a project's coordinator looks after. */
export const modulesOf = (project: Project, runs: RunMeta[], plan?: Coordination) =>
  runs.filter(r => r.projectId === project.id && r.id !== plan?.runId && !r.coordinator && !r.archivedAt &&
    (!r.workdir || r.workdir === (plan?.modules[r.id]?.tree?.dir ?? project.folder)));
const stamp = (at: number) => new Date(at).toLocaleString("zh-CN", { hour12: false });

function ProjectPicker({ projects, value, onChange, all }: {
  projects: Project[]; value: string; onChange: (id: string) => void; all?: boolean;
}) {
  const names = new Set<string>(), repeated = new Set<string>();
  for (const p of projects) {
    if (names.has(p.name)) repeated.add(p.name);
    names.add(p.name);
  }
  return (
    <label className="coord-picker">
      <WorkspaceIcon name="folder" size={17} />
      <select aria-label={all ? "按项目查看记录" : "选择统筹项目"} value={value} onChange={e => onChange(e.target.value)}>
        {all && <option value="">全部项目</option>}
        {projects.map(p => <option key={p.id} value={p.id}>{p.name}{repeated.has(p.name) ? " · " + p.folder : ""}</option>)}
      </select>
    </label>
  );
}

function Owner({ project, agents, plan, run, settings, quota, presets, manageGroups, submit, open }: {
  project: Project; agents: AgentDef[]; plan?: Coordination; run?: RunMeta; settings: Partial<Settings>; quota: Quota;
  presets: GroupPresets | null; manageGroups: () => void; submit: Submit; open: (id: string) => void;
}) {
  const choices = leadChoices(agents);
  const [editing, edit] = useState(false);
  const [goal, setGoal] = useState(plan?.goal ?? "");
  const [mode, setMode] = useState<CoordinationMode>(plan?.mode ?? "managed");
  const existing = plan?.runId;
  const form = !existing || editing;
  // Nothing happens by itself in plan mode, so a new coordinator cannot have it.
  const saved = (): RunOptions => run ? { ...DEFAULT_OPTS, ...run.options, permission: run.options?.permission ?? "whitelist" }
    : { ...DEFAULT_OPTS, permission: project.permission === "plan" ? "whitelist" : project.permission ?? "whitelist" };
  const [draft, setOptions] = useState(saved);
  const options = form ? draft : saved();
  const permission = options.permission!;
  const groups = savedGroups(presets);
  /** The group of the conversation as it is, which keeps its lead even where the preset has got another one. */
  const present = existing && plan.lead ? managedGroup(presets, agents, plan.lead, run?.options?.groupId, true) : undefined;
  const preset = groups.find(g => g.id === (options.groupId ?? present?.id ?? (newGroupId(presets) || groups[0]?.id)));
  const group = present && (!preset || preset.id === present.id) ? present : preset && managedGroup(presets, agents, preset.lead, preset.id, true);
  const lead = group?.lead ?? plan?.lead ?? "claude";
  const change = existing && plan.lead !== lead;
  const available = !!group && choices.some(c => c.id === lead);
  const names = (id: string) => id === "claude" ? who(id).name : agents.find(a => a.id === id)?.name ?? id;
  const { fields, refresh, describe } = useModelPicker({ quota, opts: options, setOpts: setOptions, agents, settings });
  useEffect(() => { if (form && lead) refresh(lead); }, [form, lead, refresh]);
  /** The next command starts a new conversation. */
  const starts = !run || !!run.archivedAt || !!change;
  const pickPermission = (next: Permission) => {
    if (next !== "full" || confirm(FULL_CONFIRM)) setOptions({ ...options, permission: next });
  };
  const apply = async () => {
    const text = goal.trim();
    if (starts) {
      if (await submit({ action: "setup", lead, goal: text, mode, options: { ...options, groupId: preset?.id } })) edit(false);
      return;
    }
    // Another model or permission alone must not restart the review of a release.
    const command: CoordinationCommand | undefined = plan!.goal !== text ? { action: "setup", lead, goal: text, mode }
      : plan!.mode !== mode ? { action: "mode", mode } : undefined;
    if (await submit(command, JSON.stringify(options) === JSON.stringify(saved()) ? undefined : options)) edit(false);
  };
  return (
    <section className="coord-owner">
      <div className="coord-row">
        <PresenceAvatar who={lead} size={36} />
        <div className="coord-name">
          <h2>{existing ? who(plan.lead!).name + " 负责统筹" : "建立统筹对话"}</h2>
          <p>{existing ? "计划修订 " + plan.revision + (plan.paused ? " · 已暂停" : "")
            : "先确认下方的管理范围。建立后，负责人会读取纳管对话并按目标推进。"}</p>
        </div>
        {existing && <button className="btn small primary" onClick={() => open(existing)}>
          进入统筹对话<WorkspaceIcon name="forward" size={14} />
        </button>}
      </div>
      {form ? (
        <form className="coord-form" onSubmit={e => { e.preventDefault(); void apply(); }}>
          {groups.length || !presets ? <label className="field">工作组
            <select aria-label="统筹工作组" value={preset?.id ?? ""} onChange={e => setOptions({ ...options, groupId: e.target.value })}>
              {!preset && <option value="" disabled>请选择工作组</option>}
              {groups.map(g => { const usable = choices.some(c => c.id === g.lead);
                return <option key={g.id} value={g.id} disabled={!usable}>{g.name}{!usable && "（组长不可用）"}</option>; })}
            </select>
          </label> : <div className="field">工作组
            <button type="button" className="btn small" onClick={manageGroups}>{existing ? "创建工作组" : "先创建工作组"}</button>
          </div>}
          <label className="field">管理模式
            <select aria-label="管理模式" value={mode} onChange={e => setMode(e.target.value as CoordinationMode)}>
              {Object.entries(modeNames).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
          {group && <p className="coord-span coord-team">
            <span><b>组长</b>{names(lead)}</span>
            {group.deputy && <span><b>副组长</b>{names(group.deputy)}</span>}
            {group.members.some(m => m.id !== group.deputy) && <span><b>组员</b>{group.members.filter(m => m.id !== group.deputy).map(m => names(m.id)).join("、")}</span>}
          </p>}
          <p className="coord-span" data-warning={mode === "auto"}>{descriptions[mode]}</p>
          <div className="coord-span coord-options">
            <label className="field">权限等级
              <select aria-label="权限等级" value={permission} data-full={permission === "full"} onChange={e => pickPermission(e.target.value as Permission)}>
                {PERMISSIONS.filter(p => p !== "plan" || permission === "plan").map(p =>
                  <option key={p} value={p} disabled={p === "plan"}>{PERM_INFO[p].name}{p === "plan" ? "（无法自动跟进）" : ""}</option>)}
              </select>
            </label>
            {fields(lead, "field", "推理强度")}
          </div>
          <p className="coord-span" data-warning={permission === "full"}>{PERM_INFO[permission].tip}。统筹新建的模块沿用这个权限和工作组。模型和推理强度用于组长。{!starts && "改动从下一轮生效。"}</p>
          <label className="field coord-span">统筹目标
            <textarea aria-label="统筹目标" rows={2} maxLength={4000} placeholder="例如，跟进所有模块，独立验收后汇总进度和未解决的问题"
              value={goal} onChange={e => setGoal(e.target.value)} required />
          </label>
          <div className="coord-row coord-span">
            {change && <span className="coord-hint">这个工作组的组长不同。保存后会新建统筹对话并交接，原负责人失去调度权。</span>}
            {existing && <button type="button" className="action-minor" onClick={() => {
              setGoal(plan.goal); setMode(plan.mode); setOptions(saved()); edit(false);
            }}>取消</button>}
            <button className="btn primary" type="submit" disabled={!available || !goal.trim()} data-command="setup">
              {existing ? "保存调整" : "建立统筹对话"}
            </button>
          </div>
        </form>
      ) : <>
        <p className="coord-goal">{plan.goal}</p>
        <div className="coord-row">
          <span className="coord-mode" title={descriptions[plan.mode]}>{modeNames[plan.mode]}</span>
          {group && <span>{group.name} · {group.members.length + 1} 人</span>}
          {run && <span title={PERM_INFO[permission].tip}>{PERM_INFO[run.options?.permission ?? "whitelist"].name} · {describe(plan.lead!)}</span>}
          <button className="action-minor" onClick={() => { setOptions(saved()); edit(true); }}>调整</button>
          <span className="coord-space" />
          <button className="btn small" onClick={() => submit({ action: "wake" })} disabled={plan.paused}>立即跟进</button>
          <button className="btn small" data-command="pause" onClick={() => submit({ action: "pause", on: !plan.paused })}>
            {plan.paused ? "恢复统筹" : "暂停统筹"}
          </button>
        </div>
      </>}
      {plan?.attention && <div className="coord-attention" role="status"><WorkspaceIcon name="warn" />{plan.attention}</div>}
    </section>
  );
}

function ModuleRow({ run, plan, submit, open, published }: {
  run: RunMeta; plan?: ModulePlan; submit: Submit; open: () => void; published: boolean;
}) {
  const scope = plan?.scope ?? "managed";
  const choice = plan?.lock ?? plan?.choice;
  const verdict = plan?.verdict;
  const selectable = scope !== "excluded";
  return (
    <article className="coord-module" data-module={run.id} data-verdict={verdict} data-scope={scope}>
      <div className="coord-title">
        <button title={run.title} onClick={open}>{run.title}</button>
        <small>{STATUS_TEXT[run.status]}{plan?.tree && " · " + plan.tree.branch}</small>
      </div>
      {selectable && <>
        <span className="coord-verdict">{verdict === "passed" ? "已通过" : verdict === "rework" ? "需返工" : "待验收"}</span>
        <label className="coord-choice">
          <select aria-label={"发布范围 · " + run.title} value={plan?.lock ?? "clear"} disabled={published}
            onChange={e => submit({ action: "lock", id: run.id, lock: e.target.value as ReleaseChoice | "clear" })}>
            <option value="clear">{plan?.lock ? "解除锁定" : choice === "include" ? "本次发布" : choice === "defer" ? "延期" : "待规划"}</option>
            <option value="include">必须纳入</option>
            <option value="defer">本次延期</option>
          </select>
          {plan?.lock && <small>手动锁定</small>}
        </label>
      </>}
      <select aria-label={"管理范围 · " + run.title} value={scope} onChange={e =>
        submit({ action: "scope", id: run.id, scope: e.target.value as ModuleScope })}>
        <option value="managed">{selectable ? "统筹管理" : "恢复管理"}</option>
        <option value="manual">手动接管</option>
        <option value="excluded">排除</option>
      </select>
      {selectable && run.quotaPause && <div className="coord-span coord-review">
        <p>{run.quotaPause.detail}</p>
        <ResumeControls runId={run.id} pause={run.quotaPause} />
      </div>}
      {selectable && (plan?.reason || plan?.evidence || plan?.tree || plan?.commit) && <div className="coord-span coord-review">
        {plan.reason && <p>{plan.lock && plan.choice && plan.lock !== plan.choice ? "负责人原建议 · " : ""}{plan.reason}</p>}
        {(plan.evidence || plan.tree || plan.commit) && <details>
          <summary>{verdict === "rework" ? "查看问题" : plan.evidence ? "查看证据" : "查看工作区"}</summary>
          {plan.reviewedAt && <small>{stamp(plan.reviewedAt)}</small>}
          {plan.evidence && <p>{plan.evidence}</p>}
          {plan.base && <div>基线 <code>{plan.base}</code></div>}
          {plan.commit && <div>提交 <code>{plan.commit}</code></div>}
          {plan.tree && <div>工作区 <code>{plan.tree.dir}</code></div>}
        </details>}
      </div>}
    </article>
  );
}

function Modules({ modules, plan, submit, open }: {
  modules: RunMeta[]; plan?: Coordination; submit: Submit; open: (id: string) => void;
}) {
  const visible = modules.filter(m => plan?.modules[m.id]?.scope !== "excluded");
  const excluded = modules.filter(m => plan?.modules[m.id]?.scope === "excluded");
  const included = visible.filter(m => (plan?.modules[m.id]?.lock ?? plan?.modules[m.id]?.choice) === "include");
  const passed = included.filter(m => plan?.modules[m.id]?.verdict === "passed").length;
  const row = (m: RunMeta) => <ModuleRow key={m.id} run={m} plan={plan?.modules[m.id]} submit={submit}
    open={() => open(m.id)} published={plan?.release?.stage === "published"} />;
  return (
    <section className="coord-modules">
      <div className="coord-row">
        <h2>模块对话 <span>{visible.length}</span></h2>
        <span className="coord-space" />
        <span>本次发布 {included.length} 项</span>
        <span className="coord-passed">已验收 {passed} 项</span>
        {!!included.length && <progress value={passed} max={included.length} aria-label="本次发布验收进度" />}
      </div>
      <p className="coord-hint">新对话默认纳管。手动接管后只跟踪进度，排除后停止读取和派工。排除会清除该模块的发布锁定和验收记录，不影响已送达的任务。</p>
      {visible.length ? <div className="coord-list">
        <div className="coord-labels" aria-hidden><span>对话</span><span>独立验收</span><span>发布范围</span><span>管理范围</span></div>
        {visible.map(row)}
      </div> : <p className="coord-placeholder">暂无纳管对话</p>}
      {!!excluded.length && <details className="coord-exclusions">
        <summary>独立对话 {excluded.length} 个 · 管理排除项</summary>
        {excluded.map(row)}
      </details>}
    </section>
  );
}

const stages = { building: "正在构建", ready: "待确认发布", publishing: "正在发布", published: "已发布", failed: "发布失败" };
/** What is planned or going on for a release, in a few words. */
export function releaseLabel({ release, version }: Coordination) {
  if (!release) return version ? "计划发布 v" + version : "";
  return (version ? "v" + version + " " : "") + (release.stage === "ready" && !release.runId ? "候选分支已推送" : stages[release.stage]);
}
const installStates: Record<string, string> = {
  waiting: "等待本机空闲", verifying: "正在校验更新", installing: "正在安装", installed: "本机已更新",
  cancelled: "已取消更新", error: "本机更新失败",
};

function Release({ plan, submit, running }: { plan: Coordination; submit: Submit; running: string[] }) {
  const [editing, edit] = useState(false);
  const [next, confirmNext] = useState(false);
  const { release, install, version, remote, target, notes, revision } = plan;
  const stage = release?.stage;
  const published = stage === "published";
  const branchOnly = stage === "ready" && !release?.runId;
  const frozen = plan.paused || plan.releasePaused;
  const installing = install && ["waiting", "verifying", "installing"].includes(install.state);
  const candidate = release?.candidate;
  const save = async (form: HTMLFormElement) => {
    const data = new FormData(form);
    const value = (name: string) => String(data.get(name) ?? "").trim();
    if (await submit({ action: "plan", version: value("version"), remote: value("remote"), target: value("target"), notes: value("notes") })) edit(false);
  };
  return (
    <section className="coord-release">
      <div className="coord-row">
        <h2>版本发布{version ? " · " + version : ""}</h2>
        {stage && <b data-stage={stage}>{branchOnly ? "候选分支已推送" : stages[stage]}</b>}
        <span className="coord-space" />
        {!published && !editing && <button className="btn small" onClick={() => edit(true)}>{remote ? "调整发布计划" : "配置发布"}</button>}
        {(!published || plan.releasePaused) && <button className="btn small" data-command="pauseRelease" onClick={() =>
          submit({ action: "pauseRelease", on: !plan.releasePaused })}>{plan.releasePaused ? "恢复发布" : "暂停发布"}</button>}
      </div>
      {editing && !published ? <form className="coord-form" onSubmit={e => { e.preventDefault(); void save(e.currentTarget); }}>
        <label className="field coord-span">仓库地址
          <input name="remote" placeholder="不含凭据的 HTTPS 或 Git SSH 地址" autoComplete="off" maxLength={500} defaultValue={remote} />
        </label>
        <label className="field">目标分支<input name="target" required maxLength={180} defaultValue={target} /></label>
        <label className="field">版本号<input name="version" pattern="(0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.](0|[1-9][0-9]*)" title="请用 2.6.0 这样的格式，留空不发版" maxLength={60} placeholder="例如 2.6.0，留空不发版" defaultValue={version} /></label>
        <label className="field coord-span">发布说明<textarea name="notes" rows={3} maxLength={8000} defaultValue={notes} /></label>
        <div className="coord-row coord-span">
          <span className="coord-hint">{plan.mode === "auto" ? "全自动模式下，有正式发布流程的项目通过验证后会自动发布。其他项目只推送候选分支。" : "更改计划后需要重新验证。未绑定正式发布流程时只推送候选分支。"}</span>
          <button className="action-minor" type="button" onClick={() => edit(false)}>取消</button>
          <button className="btn small primary" type="submit" data-command="plan">保存发布计划</button>
        </div>
      </form> : <>
        <p>{remote ? remote + " · " + target : "尚未绑定仓库。可在本地验收，暂不自动推送或发布。"}
          {remote && !version && " · 未指定版本，暂不发版。"}</p>
        {release && <p>{release.detail}</p>}
        {candidate && <p>候选提交 <code>{candidate}</code></p>}
        {(notes || release?.digest || release?.assets || release?.base) && <details>
          <summary>版本说明与校验信息</summary>
          {notes && <p>{notes}</p>}
          {release?.base && <p>基线 <code>{release.base}</code></p>}
          {release?.digest && <p>摘要 <code>{release.digest}</code></p>}
          {Object.entries(release?.assets ?? {}).map(([name, asset]) => <p key={name}>{name} · {asset.size.toLocaleString()} 字节 · SHA-256 <code>{asset.sha256}</code></p>)}
        </details>}
        <div className="coord-row">
          {release?.url && <button className="linkbtn" onClick={() => window.mao.openExternal(release.url!)}>查看发布详情</button>}
          {stage === "ready" && !branchOnly && candidate && <button className="btn small primary" disabled={frozen}
            data-command="publish" onClick={() => submit({ action: "publish", candidate, revision })}>确认发布 {version}</button>}
          {stage === "failed" && <button className="btn small" disabled={frozen} onClick={() => submit({ action: "retry" })}>重试发布</button>}
          {published && !next && <button className="btn small" onClick={() => confirmNext(true)}>下一批次</button>}
          {published && next && <>
            <span>新批次将清除本次发布锁定和验收记录，保留执行历史。</span>
            <button className="btn small" onClick={() => confirmNext(false)}>取消</button>
            <button className="btn small primary" onClick={async () => { if (await submit({ action: "next" })) confirmNext(false); }}>确认开启</button>
          </>}
        </div>
      </>}
      {(published || install) && <div className="coord-install">
        <div className="coord-row">
          <WorkspaceIcon name="update" /><h3>本机更新 {install?.version}</h3>
          {install && <span>{installStates[install.state] ?? install.state}</span>}
          {install?.remainingSec != null && <span>还需空闲 {install.remainingSec} 秒</span>}
          <span className="coord-space" />
          {installing && install.state !== "installing" && <button className="btn small" onClick={() =>
            submit({ action: "cancelInstall" })}>取消等待</button>}
          {published && candidate && !installing && !(install?.state === "installed" && install.version === version) &&
            <button className="btn small" disabled={frozen} data-command="install" onClick={() => submit({ action: "install", candidate, revision })}>
              空闲后更新至 {version}
            </button>}
        </div>
        {install?.message && install.message !== installStates[install.state] && <p>{install.message}</p>}
        {installing && running.length > 0 && <p>仍在工作 · {running.join("、")}</p>}
      </div>}
    </section>
  );
}

function ProjectPlan({ project, projects, agents, open, runs, coordination, settings, quota, presets, manageGroups }: PanelProps) {
  const plan = coordination.plans?.[project.id];
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const alert = useRef<HTMLDivElement>(null);
  const manager = runs.find(r => r.id === plan?.runId);
  const submit: Submit = async (command, options) => {
    if (busy) return false;
    setBusy(true);
    setError("");
    try {
      if (options && manager) await window.mao.setRunOptions(manager.id, options);
      if (command) await coordination.send(project.id, command);
      return true;
    } catch (e) {
      setError(cleanError(e));
      requestAnimationFrame(() => alert.current?.scrollIntoView({ block: "nearest" }));
      return false;
    } finally { setBusy(false); }
  };
  const modules = modulesOf(project, runs, plan)
    .sort((a, b) => b.startedAt - a.startedAt);
  const active = new Map<string, number>();
  for (const run of runs) if (run.status === "running" || run.quotaPause?.state === "saving" || run.quotaPause?.state === "scheduled") {
    const id = run.projectId ?? "";
    active.set(id, (active.get(id) ?? 0) + 1);
  }
  const running = [...active].map(([id, n]) => {
    const p = projects.find(other => other.id === id);
    const name = p && projects.some(other => other.id !== id && other.name === p.name) ? p.name + "（" + p.folder + "）" : p?.name;
    return (name ?? "其他项目") + " " + n + " 个对话";
  });
  return (
    <fieldset disabled={busy} className="coord-plan" aria-busy={busy}>
      {error && <div ref={alert} className="coord-attention" role="alert">{error}</div>}
      <Owner key={[plan?.lead, plan?.mode ?? "managed", plan?.runId, plan?.goal].join(":")} project={project} agents={agents} plan={plan} run={manager} settings={settings} quota={quota}
        presets={presets} manageGroups={manageGroups} submit={submit} open={open} />
      {plan?.runId && <Release plan={plan} submit={submit} running={running} />}
      <Modules modules={modules} plan={plan} submit={submit} open={open} />
    </fieldset>
  );
}

export function CoordinationPanel(props: PanelProps) {
  const { projects, project, select, coordination, history, back } = props;
  return (
    <section className="coord" aria-label="项目统筹">
      <div className="coord-row">
        {back && <button className="action-minor coord-back" data-command="all" onClick={back}><WorkspaceIcon name="back" size={14} />全部统筹</button>}
        <ProjectPicker value={project.id} projects={projects} onChange={select} />
        <span className="coord-path" title={project.folder}>
          {projects.some(p => p.id !== project.id && p.name === project.name) ? "" : project.folder}
        </span>
        <button className="action-minor" onClick={history}>查看统筹记录</button>
      </div>
      {coordination.plans ? <ProjectPlan key={project.id} {...props} /> : !coordination.error && <p>正在读取统筹设置…</p>}
    </section>
  );
}

export function CoordinationHistory({ plans, projects, runs, open, initialProject, back }: {
  plans?: Record<string, Coordination>; projects: Project[]; runs: Map<string, RunMeta>; open: (id: string) => void; initialProject?: string; back: () => void;
}) {
  const [selected, select] = useState(initialProject ?? "");
  const [limit, setLimit] = useState(60);
  const active = projects.some(p => p.id === selected) ? selected : "";
  const records = useMemo(() => projects.filter(p => !active || p.id === active).flatMap(p =>
    (plans?.[p.id]?.history ?? []).map(entry => ({ ...entry, project: p }))).sort((a, b) => b.at - a.at),
    [plans, projects, active]);
  return (
    <section className="coord" aria-label="统筹记录">
      <div className="coord-row">
        <button className="action-minor coord-back" onClick={back}><WorkspaceIcon name="back" size={14} />项目统筹</button>
        <ProjectPicker value={active} projects={projects} onChange={id => { select(id); setLimit(60); }} all />
        <span className="coord-hint">统筹记录：负责人的决定、验收和发布</span>
      </div>
      {records.length ? <ol className="coord-history">
        {records.slice(0, limit).map((entry, i) => {
          const run = entry.runId && runs.get(entry.runId);
          return <li key={i}>
            <time dateTime={new Date(entry.at).toISOString()}>{stamp(entry.at)}</time>
            <div><b title={entry.project.folder}>{entry.project.name}</b>
              {run && run.projectId === entry.project.id && <button className="linkbtn" onClick={() => open(run.id)}>{run.title}</button>}
              <p>{entry.text}</p>
            </div>
          </li>;
        })}
      </ol> : <div className="action-empty"><WorkspaceIcon name="log" size={32} /><h2>{plans ? "暂无统筹记录" : "正在读取记录…"}</h2></div>}
      {records.length > limit && <button className="btn small" onClick={() => setLimit(limit + 60)}>加载更多记录</button>}
    </section>
  );
}
