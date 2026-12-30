import { useEffect, useRef, useState, type ReactNode } from "react";
import { WorkspaceIcon } from "./WorkspaceIcon";
import { useUpdateStatus } from "./useUpdateStatus";
import type { AgentDef, AppInfo, GroupPresets, MaoApi, Quota, Settings, UpdateStatus, WorkGroup } from "../../shared/types";
import { Avatar, IS_MAC, STUDIO_ICON, cleanError } from "./display";
import { APP_NAME } from "../../shared/brand";
import type { AccountStatus } from "../../shared/account";
import { AccountPage } from "./AccountPage";
import { AgentSettings } from "./AgentSettings";
import { MacPermissionsPage } from "./MacPermissions";
import { Help } from "./Help";
import { who } from "./derive";

import { allGroups, deputyChoices, leadChoices, leadKind, memberPool, newGroupId } from "../../shared/groups";
import { NO_COAUTHOR_LABEL } from "../../shared/hardrules";
const mao = (window as unknown as { mao: MaoApi }).mao;

/** One line of a settings list: what it is on the left, its control on the right. */
function Row({ label, hint, help, children }: { label: string; hint?: string; help?: ReactNode; children: ReactNode }) {
  return (
    <label className="set-row">
      <span className="set-label">
        {label}
        {help}
        {hint && <small>{hint}</small>}
      </span>
      {children}
    </label>
  );
}

/** 工作组预设: shared by every project; the right panel of a conversation only picks one. */
function GroupPresetsSection({ agents, presets }: { agents: AgentDef[]; presets: GroupPresets | null }) {
  const groups = allGroups(presets, agents);
  const [edit, setEdit] = useState<WorkGroup | null>(null);
  const [err, setErr] = useState("");
  const nameOf = (id: string) => (id === "claude" ? who(id).name : (agents.find((a) => a.id === id)?.name ?? id));
  const run = (f: () => Promise<unknown>) => {
    setErr("");
    f().catch((e) => setErr(cleanError(e)));
  };
  const preferred = newGroupId(presets);
  const move = (n: number, d: number) => {
    const ids = groups.map((g) => g.id);
    [ids[n], ids[n + d]] = [ids[n + d], ids[n]];
    run(() => mao.orderGroupPresets(ids));
  };
  const fresh = (): WorkGroup => ({ id: "", name: "", lead: "", members: [] });
  return (
    <section className="s-groups">
      <header className="page-head sec-head">
        <h2>
          工作组
          <Help>
            各项目共用工作组。可以在新对话里逐次选择，也可以在这里设为默认，随时取消。
            <br />
            组长负责规划、委派与审查。副组长参与风险讨论和复核。所有成员遵循当前对话权限。
            <br />
            任务做到一半组长的额度用完时，会自动换到列表里的下一个工作组接着做（组长也没额度的会跳过）。用上移、下移调整先后。
          </Help>
        </h2>
        <button className="btn primary agent-add" onClick={() => setEdit(fresh())}>
          <WorkspaceIcon name="plus" />新建预设
        </button>
      </header>
      {!groups.length && !edit && <p className="page-note">还没有工作组。新建预设，选择组长和参与协作的成员。</p>}
      {edit && <GroupPresetEditor key={edit.id || "new"} agents={agents} group={edit} onClose={() => setEdit(null)} />}
      <div className="set-group gp-list">
        {groups.map((g, n) => {
          const isDefault = g.id === preferred;
          return (
            <div key={g.id} className={"set-row gp-row" + (isDefault ? " cur" : "")}>
              <span className="gp-rank" title={"第 " + (n + 1) + " 顺位。组长额度用完时，按这个顺序换到下一个工作组"}>{n + 1}</span>
              <div className="gp-main">
                <div className="gp-top">
                  <b title={g.name}>{g.name}</b>
                  {isDefault && <span className="tag ok">新对话使用</span>}
                </div>
                <div className="gp-members">
                  <span className="wg-m lead">
                    <Avatar who={g.lead} size={20} /><span className="wg-name" title={nameOf(g.lead)}>{nameOf(g.lead)}</span><span className="tag role r-lead">组长</span>
                  </span>
                  {g.members.map((m) => (
                    <span key={m.id} className="wg-m">
                      <Avatar who={m.id} size={20} /><span className="wg-name" title={nameOf(m.id)}>{nameOf(m.id)}</span>{m.id === g.deputy ? <span className="tag deputy role r-deputy">副组长</span> : null}
                    </span>
                  ))}
                </div>
              </div>
              <div className="gp-actions">
                <button className="btn small" onClick={() => run(() => mao.setDefaultGroup(isDefault ? "" : g.id))}
                  title={isDefault ? "新对话时再选择工作组" : "新对话默认用这个工作组"}>
                  {isDefault ? "取消默认" : "设为默认"}
                </button>
                <button className="btn small icon ghost" disabled={n === 0} onClick={() => move(n, -1)} title="上移" aria-label="上移">
                  <WorkspaceIcon name="send" size={14} />
                </button>
                <button className="btn small icon ghost" disabled={n === groups.length - 1} onClick={() => move(n, 1)} title="下移" aria-label="下移">
                  <WorkspaceIcon name="down" size={14} />
                </button>
                <button className="btn small icon ghost" onClick={() => setEdit(presets?.groupPresets?.find((x) => x.id === g.id) ?? g)} title="编辑" aria-label={"编辑 " + g.name}>
                  <WorkspaceIcon name="edit" size={14} />
                </button>
                <button className="btn small icon ghost danger" onClick={() => confirm(`删除工作组预设「${g.name}」？已有对话会保留，继续时需要重新选择工作组。`) && run(() => mao.saveGroupPreset(null, g.id))}
                  title="删除" aria-label={"删除 " + g.name}>
                  <WorkspaceIcon name="trash" size={14} />
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {err && <div className="set-hint bad-text">{err}</div>}
    </section>
  );
}

export function GroupPresetEditor({ agents, group, onClose }: { agents: AgentDef[]; group: WorkGroup; onClose: (saved?: WorkGroup) => void }) {
  const [g, setG] = useState<WorkGroup>(group);
  const [err, setErr] = useState("");
  const leads = leadChoices(agents);
  const leader = agents.find(a => a.id === g.lead);
  const missing = !leads.some(l => l.id === g.lead);
  const pool = g.lead ? memberPool(agents, g.lead) : [];
  const isIn = (id: string) => g.members.some((m) => m.id === id);
  const toggle = (id: string, on: boolean) =>
    setG({ ...g, deputy: !on && g.deputy === id ? undefined : g.deputy, members: on ? [...g.members.filter((m) => m.id !== id), { id, role: "组员" }] : g.members.filter((m) => m.id !== id) });
  const move = (i: number, d: number) => {
    const list = [...g.members];
    const j = i + d;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    setG({ ...g, members: list });
  };
  /** A member that becomes the lead changes places with the lead before it. */
  const setLead = (id: string) =>
    setG({ ...g, lead: id, deputy: g.deputy === id ? undefined : g.deputy, members: g.members.flatMap((m) => (m.id !== id ? [m] : missing ? [] : [{ id: g.lead, role: "组员" }])) });
  const deps = g.lead ? deputyChoices(agents, g.lead) : [];
  const nameOf = (id: string) => (id === "claude" ? who(id).name : (agents.find((a) => a.id === id)?.name ?? id));
  const save = async () => {
    setErr("");
    try {
      const saved = await mao.saveGroupPreset({ ...g, members: g.members.filter((m) => m.id !== g.lead) });
      onClose(saved ?? undefined);
    } catch (e) {
      setErr(cleanError(e));
    }
  };
  return (
    <div className="set-group gp-editor">
      <h3 className="set-title">{group.id ? "编辑预设" : "新建预设"}</h3>
      <Row label="名字">
        <input value={g.name} onChange={(e) => setG({ ...g, name: e.target.value })} placeholder="例如：Gemini 带队" autoFocus />
      </Row>
      <Row label="组长">
        <select aria-label="组长" value={g.lead} onChange={(e) => setLead(e.target.value)}>
          {!g.lead && <option value="" disabled>请选择组长</option>}
          {g.lead && missing && <option disabled value={g.lead}>{nameOf(g.lead)}（已停用或移除）</option>}
          {leads.map((l) => (
            <option key={l.id} value={l.id}>
              {nameOf(l.id)}
            </option>
          ))}
        </select>
      </Row>
      {!g.lead ? null : missing ? <div className="gp-note bad-text">请更换组长，或在「智能体」里重新启用它。</div> :
        leadKind(leader) === "coordinator" ? (
          <div className="gp-note" role="note">
            {nameOf(g.lead)} 负责回复、分工和审查。
            {leader?.type === "openai" ? <>
              可按当前对话权限独立工作，自己的改动由你批准。
              对话、工具输出和委派结果会发往配置的接口。
            </> : "可通过工作室项目工具独立执行任务，自己的改动由你批准。"}
          </div>
        ) : <div className="gp-note">在「智能体」里添加并启用自定义 API 或命令行智能体后，也能在这里选为组长。</div>}
      <Row label="副组长">
        <select
          aria-label="副组长"
          disabled={!g.lead}
          value={g.deputy ?? ""}
          onChange={(e) => {
            const d = e.target.value || undefined;
            setG({ ...g, deputy: d, members: d && !isIn(d) ? [...g.members, { id: d, role: "组员" }] : g.members });
          }}
        >
          <option value="">不设副组长</option>
          {deps.map((l) => (
            <option key={l.id} value={l.id}>
              {nameOf(l.id)}
            </option>
          ))}
        </select>
      </Row>
      <div className="set-row stacked">
        <span className="set-label">成员</span>
        <div className="gp-pool">
          {pool.map((a) => (
            <label key={a.id} className="check">
              <input type="checkbox" value={a.id} checked={isIn(a.id)} disabled={a.id === g.deputy} onChange={(e) => toggle(a.id, e.target.checked)} /> {nameOf(a.id)}
            </label>
          ))}
          {!pool.length && <span className="muted small">{g.lead ? "没有其他启用的智能体" : "请先选择组长"}</span>}
        </div>
      </div>
      <div className="set-row stacked">
        <span className="set-label">
          成员顺序
          <Help>成员在右侧面板和输入框下方的显示顺序。</Help>
        </span>
        <div className="gp-order">
          {g.members.map((m, i) => (
            <div key={m.id} className="gp-ord-row">
              <Avatar who={m.id} size={22} /><span className="wg-name" title={nameOf(m.id)}>{nameOf(m.id)}</span>{m.id === g.deputy && <span className="tag deputy role r-deputy">副组长</span>}
              <button className="btn small icon ghost" disabled={i === 0} onClick={() => move(i, -1)} title="上移" aria-label="上移">
                <WorkspaceIcon name="send" size={14} />
              </button>
              <button className="btn small icon ghost" disabled={i === g.members.length - 1} onClick={() => move(i, 1)} title="下移" aria-label="下移">
                <WorkspaceIcon name="down" size={14} />
              </button>
            </div>
          ))}
        </div>
      </div>
      <div className="row wg-actions">
        {err && <span role="alert" className="small bad-text">{err}</span>}
        <button className="btn" onClick={() => onClose()}>
          取消
        </button>
        <button className="btn primary" disabled={missing} onClick={save}>
          保存
        </button>
      </div>
    </div>
  );
}

/** 规则: rules every agent must follow (lead, deputy, members), whatever program runs it. */
function HardRulesSection({ s, onSave }: { s: Settings; onSave: (h: NonNullable<Settings["hardRules"]>) => void }) {
  const h = s.hardRules ?? {};
  const custom = h.custom ?? [];
  const [draft, setDraft] = useState("");
  const [edit, setEdit] = useState<{ i: number; v: string } | null>(null);
  const save = (p: Partial<NonNullable<Settings["hardRules"]>>) => onSave({ ...h, ...p });
  return (
    <section className="s-rules">
      <header className="page-head">
        <h2>
          协作规则
          <Help wide>
            <p>所有智能体（组长、副组长、组员，不管用哪个程序）都必须遵守，优先于其他任何说明。发给智能体的是英文版，对你说话仍然用中文。</p>
            <p>「禁止署名」除了写进提示词，还会在技术上拦住：Claude Code 自带的 Co-Authored-By / “Generated with” 署名关闭；智能体运行的 git 提交会经过应用的提交钩子，去掉 AI 署名行。你仓库自己的钩子照常运行，不改任何仓库或全局 git 配置。确实需要署名时，在对话里明确说，并临时关掉这一条。</p>
          </Help>
        </h2>
      </header>
      <div className="set-group">
        <Row label={NO_COAUTHOR_LABEL}>
          <input type="checkbox" role="switch" checked={h.noCoAuthor !== false} onChange={(e) => save({ noCoAuthor: e.target.checked })} />
        </Row>
      </div>
      <h3 className="set-title">我的规则</h3>
      <div className="set-group">
        {custom.map((r, i) => (
          <div key={i} className="set-row rule-row">
            <span className="gp-rank">{i + 1}</span>
            {edit?.i === i ? (
              <>
                <textarea aria-label={"规则 " + (i + 1)} value={edit.v} onChange={(e) => setEdit({ i, v: e.target.value })} rows={2} autoFocus />
                <div className="row">
                  <button className="btn small" onClick={() => setEdit(null)}>
                    取消
                  </button>
                  <button className="btn small primary" disabled={!edit.v.trim()} onClick={() => (save({ custom: custom.map((x, k) => (k === i ? edit.v.trim() : x)) }), setEdit(null))}>
                    保存
                  </button>
                </div>
              </>
            ) : (
              <>
                <span className="rule-text">{r}</span>
                <div className="row">
                  <button className="btn small icon ghost" title="编辑" aria-label={"编辑规则 " + (i + 1)} onClick={() => setEdit({ i, v: r })}>
                    <WorkspaceIcon name="edit" size={14} />
                  </button>
                  <button className="btn small icon ghost danger" title="删除" aria-label={"删除规则 " + (i + 1)} onClick={() => confirm("删除这条规则？") && save({ custom: custom.filter((_, k) => k !== i) })}>
                    <WorkspaceIcon name="trash" size={14} />
                  </button>
                </div>
              </>
            )}
          </div>
        ))}
        <div className="set-row rule-row add">
          <textarea aria-label="新规则" value={draft} onChange={(e) => setDraft(e.target.value)} rows={2} placeholder="加一条规则，中文英文都行。例如：不要修改 migrations 目录里的文件" />
          <button className="btn" disabled={!draft.trim()} onClick={() => (save({ custom: [...custom, draft.trim()] }), setDraft(""))}>
            添加
          </button>
        </div>
      </div>
    </section>
  );
}

function UpdateRow({ status: s }: { status: UpdateStatus | null }) {
  const [ipcError, setIpcError] = useState("");
  if (!s) return null;
  const check = async () => {
    setIpcError("");
    try {
      await mao.checkUpdate();
    } catch (error) {
      setIpcError(cleanError(error));
    }
  };
  const checking = s.state === "checking";
  const downloading = s.state === "downloading";
  const text: Record<UpdateStatus["state"], string> = {
    idle: "可以检查是否有新版本",
    checking: "正在检查最新版本…",
    latest: "已是最新版本",
    available: "v" + s.version + " 需手动安装",
    downloading: "正在下载 v" + s.version + (s.percent != null && s.percent >= 0 ? " · " + s.percent + "%" : ""),
    ready: "v" + s.version + (s.protected ? " 已下载，请在控制中心查看项目统筹的安装授权" : " 已下载，重启即可安装"),
    error: "更新未完成",
  };
  const error = ipcError || s.error || s.reason;
  const checked = s.checkedAt && new Date(s.checkedAt);
  return (
    <div className="set-row update-row">
      <div className="update-state" role="status">
        <b>{text[s.state]}</b>
        {downloading && <progress aria-label="更新下载进度" max={100} value={s.percent != null && s.percent >= 0 ? s.percent : undefined} />}
        {error && (
          <span className="bad-text">
            {s.state === "ready" ? "未能获取最新版本，仍保留已下载的安装包。" : ""}
            {error}
          </span>
        )}
        {s.state === "available" && <span>请下载 dmg，退出工作室后把应用拖到「应用程序」替换旧版。</span>}
        {!!checked && <time dateTime={checked.toISOString()}>上次检查 {checked.toLocaleString("zh-CN", { hour12: false })}</time>}
      </div>
      <div className="update-actions">
        <button className="btn check-update" disabled={checking || downloading} onClick={check}>
          {checking ? "正在检查…" : "检查更新"}
        </button>
        {(s.state === "available" || (s.state === "ready" && !s.protected)) && (
          <button className="btn primary" onClick={() => mao.installUpdate(s.state, s.version)}>
            {s.state === "ready" ? "立即重启并更新" : "前往下载"}
          </button>
        )}
      </div>
    </div>
  );
}

function WorkspaceSetting() {
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    mao.defaultWorkdir().then(setFolder).catch((e) => setError(cleanError(e))).finally(() => setBusy(false));
  }, []);
  const change = async () => {
    setBusy(true);
    try {
      const next = await mao.pickDir(folder || undefined);
      if (!next) return;
      setFolder(await mao.setDefaultWorkdir(next));
      setError("");
    } catch (e) {
      setError(cleanError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="set-row path-row workspace-path">
      <span className="set-label">
        默认工作区<span className="path-kind">仅此电脑</span>
        <code title={folder}>{folder}</code>
        <small>新项目会在这里创建同名文件夹。更改位置不会移动已有项目。</small>
        {error && <span role="alert" className="bad-text">{error}</span>}
      </span>
      <button className="btn small" aria-label="更改默认工作区" disabled={busy} onClick={change}>更改…</button>
    </div>
  );
}

// ------------------------------------------------------------------ settings page
/** The team, then the app itself, then its version. */
const settingsPages = [
  ["agents", "智能体"],
  ["groups", "工作组"],
  ["models", "任务调度"],
  ["rules", "协作规则"],
  ["account", "账号与同步", "first"],
  ["appearance", "外观与窗口"],
  ["permissions", "系统权限"],
  ["data", "数据与日志"],
  ["about", "关于与更新", "first"],
] as const;
type SettingsPageId = (typeof settingsPages)[number][0];

export function SettingsPage({
  agents,
  quota,
  presets,
  focus,
  initialAgent,
  account,
  onAccount,
  onClose,
}: {
  agents: AgentDef[];
  quota: Quota;
  presets: GroupPresets | null;
  focus?: "groups" | "permissions" | "account";
  account: AccountStatus;
  onAccount: (s: AccountStatus) => void;
  initialAgent?: string;
  onClose: () => void;
}) {
  const [page, setPage] = useState<SettingsPageId>(focus ?? "agents");
  const [visited, setVisited] = useState<SettingsPageId[]>([page]);
  const body = useRef<HTMLDivElement>(null);
  const open = (next: SettingsPageId) => {
    setPage(next);
    setVisited((previous) => (previous.includes(next) ? previous : [...previous, next]));
    body.current?.scrollTo(0, 0);
  };

  // Esc closes the settings page (unless a dialog inside it is open)
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing && !document.querySelector(".modal-bg")) onClose();
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  const [stored, setS] = useState<Settings | null>(null);
  const [pending, setPending] = useState<Partial<Settings>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const s = stored && { ...stored, ...pending };
  const [saved, setSaved] = useState(false);
  const [info, setInfo] = useState<AppInfo | null>(null);
  useEffect(() => {
    mao.getSettings().then(setS);
    mao.appInfo().then(setInfo);
  }, []);
  useEffect(() => {
    mao.getSettings().then(setS);
    setPending({});
  }, [account.mode, account.user?.id]);
  useEffect(() => { mao.getSettings().then(setS); }, [account.profileEpoch]);

  // Scheduling edits are a draft. Auto-saved switches and model changes must
  // neither commit that draft early nor discard it with an older settings copy.
  const upd = (p: Partial<Settings>) => {
    setPending((old) => ({ ...old, ...p }));
    setSaved(false);
  };
  const saveNow = async (patch: Partial<Settings>) => {
    const next = await mao.saveSettings(patch);
    const keys = Object.keys(patch) as (keyof Settings)[];
    const savedFields = Object.fromEntries(keys.map((key) => [key, next[key]]));
    setS((old) => (old ? { ...old, ...savedFields } : next));
  };
  const saveSwitch = (patch: Partial<Settings>) => {
    setSaveError("");
    saveNow(patch).catch((e) => setSaveError(cleanError(e)));
  };
  const saveAll = async () => {
    if (!s || saving) return;
    setSaving(true);
    setSaveError("");
    try {
      await saveNow(pending);
      setPending((current) => (current === pending ? {} : current));
      setSaved(true);
    } catch (e) {
      setSaveError(cleanError(e));
    } finally {
      setSaving(false);
    }
  };

  const update = useUpdateStatus();
  const hasUpdate = update?.state === "ready" || update?.state === "available";
  const dirty = Object.keys(pending).length > 0;
  return (
    <div className="settings" role="dialog" aria-modal="true" aria-label="设置">
      <div className="settings-side">
        <div className="settings-head">
          <button className="side-toggle back" autoFocus onClick={onClose} title="返回（Esc）" aria-label="返回">
            <WorkspaceIcon name="back" size={17} />
          </button>
          <h2>设置</h2>
        </div>
        <nav className="settings-nav" aria-label="设置分类">
          {settingsPages.map(([id, name, first]) => (id === "permissions" && !IS_MAC) || (account.mode === "guest" && !["agents", "account", "about", "permissions", "data"].includes(id)) ? null : (
            <button key={id} className={first} data-page={id} aria-current={page === id ? "page" : undefined} onClick={() => open(id)}>
              <WorkspaceIcon name={id} size={17} />
              {name}
              {id === "about" && hasUpdate && <i className="nav-update" aria-label="有新版本" />}
              {id === "models" && dirty && <i className="nav-dirty" aria-label="有未保存的设置" />}
            </button>
          ))}
        </nav>
      </div>
      <div className="settings-body" ref={body}>
        {/* Load a section once, then keep its drafts and installation progress alive. */}
        {visited.includes("agents") && (
          <div className="settings-page" hidden={page !== "agents"}>
            {account.mode === "guest" ? <section>
              <header className="page-head"><h2>智能体</h2></header>
              <p className="page-note">登录账号后连接智能体，或同步你已有的配置。</p>
              <button className="btn primary" onClick={() => open("account")}>登录 / 注册</button>
            </section> : s && <AgentSettings key={account.user?.id ?? "legacy"} agents={agents} quota={quota} settings={s} saveSettings={saveNow} initialAgent={initialAgent} />}
          </div>
        )}
        {visited.includes("account") && <div className="settings-page" hidden={page !== "account"}><AccountPage active={page === "account"} status={account} onStatus={onAccount} pendingSettings={dirty || saving} /></div>}
        {visited.includes("groups") && (
          <div className="settings-page" hidden={page !== "groups"}>
            <GroupPresetsSection agents={agents} presets={presets} />
          </div>
        )}
        {visited.includes("models") && (
          <div className="settings-page" hidden={page !== "models"}>
            <section className="s-defaults">
              <header className="page-head"><h2>任务调度</h2></header>
              {s && (
                <>
                  <div className="set-group">
                    <Row label="按需拆分复杂任务" hint="复杂任务并行分工，简单任务直接完成"
                      help={<Help>复杂任务优先并行分工，简单任务直接完成。任何角色都能在授权范围内操作桌面，同时只允许一人控制。保存后从下一轮生效。</Help>}>
                      <input type="checkbox" role="switch" checked={s.smartSplit !== false} onChange={(e) => upd({ smartSplit: e.target.checked })} />
                    </Row>
                    <Row label="协作策略" hint="组长提供多位候选时，按什么挑人"
                      help={<Help>按首次验收风险、预计完成时间、用量成本、额度压力的顺序加权。均衡为 40 / 25 / 20 / 15，速度优先为 35 / 45 / 10 / 10，节省额度为 35 / 15 / 35 / 15。点名和指定模型的任务保留原人选。</Help>}>
                      <select value={s.strategy ?? "balanced"} onChange={(e) => upd({ strategy: e.target.value as Settings["strategy"] })}>
                        <option value="balanced">均衡</option>
                        <option value="speed">速度优先</option>
                        <option value="economy">节省额度</option>
                      </select>
                    </Row>
                    <Row label="并行委派上限" hint="同一账号在这台电脑上同时进行的委派，1 到 8 项">
                      <span className="set-number">
                        <input type="number" min={1} max={8} value={s.parallelTasks ?? 3} onChange={(e) => upd({ parallelTasks: Number(e.target.value) })} />项
                      </span>
                    </Row>
                    <Row label="每项任务自动返工上限" hint="同一错误连续出现两次时提前停止，修改仍须审查和复验">
                      <select value={s.maxAutoRework ?? 2} onChange={e => upd({ maxAutoRework: Number(e.target.value) })}>
                        {[0, 1, 2, 3, 4, 5].map(n => <option key={n} value={n}>{n ? n + " 次" : "关闭"}</option>)}
                      </select>
                    </Row>
                  </div>
                  <h3 className="set-title">等待时间</h3>
                  <div className="set-group">
                    <Row label="单次委派超时" hint="成员超过这个时间还没交回结果，就算超时">
                      <span className="set-number">
                        <input type="number" min={60} max={3600} value={s.delegateTimeoutSec} onChange={(e) => upd({ delegateTimeoutSec: Number(e.target.value) })} />秒
                      </span>
                    </Row>
                    <Row label="等待登录" hint="成员需要登录时最多等多久，默认 600 秒，即 10 分钟">
                      <span className="set-number">
                        <input type="number" min={30} max={3600} value={s.loginWaitSec} onChange={(e) => upd({ loginWaitSec: Number(e.target.value) })} />秒
                      </span>
                    </Row>
                  </div>
                </>
              )}
              <div className="set-actions">
                <button className="btn primary" onClick={saveAll} disabled={saving || !s}>
                  保存设置
                </button>
                {saved && !dirty && <span className="ok-text small">已保存，下一轮生效</span>}
              </div>
            </section>
          </div>
        )}
        {visited.includes("appearance") && (
          <div className="settings-page" hidden={page !== "appearance"}>
            {s && (
              <section className="s-look">
                <header className="page-head"><h2>外观与窗口</h2></header>
                <h3 className="set-title">
                  外观
                  <Help>
                    液态玻璃：圆润的半透明界面，Mac 上透出系统的毛玻璃材质，Windows 11 上用
                    Mica。经典：不透明的深色界面。切换后重新打开应用生效；系统开了「减少透明度」时自动变成不透明。
                  </Help>
                </h3>
                <div
                  className="appearance-options"
                  role="radiogroup"
                  aria-label="外观"
                  onKeyDown={(event) => {
                    if (!["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown"].includes(event.key)) return;
                    event.preventDefault();
                    const other = event.currentTarget.querySelector<HTMLButtonElement>('[aria-checked="false"]');
                    other?.focus();
                    other?.click();
                  }}
                >
                  {(
                    [
                      ["glass", "液态玻璃"],
                      ["classic", "经典"],
                    ] as const
                  ).map(([v, label]) => (
                    <button
                      key={v}
                      role="radio"
                      tabIndex={(s.appearance ?? "glass") === v ? 0 : -1}
                      aria-checked={(s.appearance ?? "glass") === v}
                      className={(s.appearance ?? "glass") === v ? "on" : ""}
                      onClick={() => saveSwitch({ appearance: v })}
                    >
                      <span className={"appearance-preview " + v} aria-hidden="true">
                        <i />
                        <i />
                        <i />
                      </span>
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
                <p className="set-hint">重新打开应用后，所选外观生效。</p>
                <h3 className="set-title">
                  窗口
                  <Help wide>
                    <p>不睡眠：有任务在跑时阻止系统自动睡眠（屏幕仍会按设置关闭），任务全部结束后恢复；合上笔记本盖子仍会睡眠。</p>
                    <p>
                      {IS_MAC
                        ? "隐藏到菜单栏：点红色关闭按钮只是隐藏窗口，任务继续跑，完成或需要你处理时弹出通知；按 ⌘Q 退出。"
                        : "最小化到托盘：点 × 只是隐藏到托盘，任务继续跑，完成或需要你处理时弹出通知；右键托盘图标 →「退出」或 Ctrl+Q 真正退出。"}
                    </p>
                  </Help>
                </h3>
                <div className="set-group">
                  <Row label="运行任务时不让电脑自动睡眠">
                    <input type="checkbox" role="switch" checked={s.keepAwake !== false} onChange={(e) => saveSwitch({ keepAwake: e.target.checked })} />
                  </Row>
                  <Row label={IS_MAC ? "关闭窗口时隐藏到菜单栏" : "关闭窗口时最小化到托盘"} hint="任务继续运行，完成或需要你处理时弹出通知">
                    <input type="checkbox" role="switch" checked={s.minimizeToTray !== false} onChange={(e) => saveSwitch({ minimizeToTray: e.target.checked })} />
                  </Row>
                </div>
              </section>
            )}
          </div>
        )}
        {IS_MAC && page === "permissions" && (
          <div className="settings-page">
            <MacPermissionsPage bundle={info?.macBundle} />
          </div>
        )}
        {visited.includes("rules") && (
          <div className="settings-page" hidden={page !== "rules"}>
            {s && <HardRulesSection s={s} onSave={(h) => saveSwitch({ hardRules: h })} />}
          </div>
        )}
        {visited.includes("data") && (
          <div className="settings-page" hidden={page !== "data"}>
            <section className="s-data">
              <header className="page-head"><h2>数据与日志</h2></header>
              <div className="set-group">
                <WorkspaceSetting />
                {info && [
                  ["用户数据", "项目列表、看板、智能体、设置", info.dataDir],
                  ["对话记录", "每次运行的完整日志", info.runsDir],
                  info.packaged ? ["程序文件", "", info.resDir] : ["源码目录", "开发版", info.resDir],
                ].map(([label, hint, p]) => (
                  <div key={label} className="set-row path-row">
                    <span className="set-label">
                      {label}{hint && <span className="path-kind">{hint}</span>}
                      <code title={p}>{p}</code>
                    </span>
                    <button className="btn small" onClick={() => mao.openPath(p)}>
                      打开
                    </button>
                  </div>
                ))}
              </div>
            </section>
          </div>
        )}
        {visited.includes("about") && (
          <div className="settings-page" hidden={page !== "about"}>
            <section className="s-about">
              <div className="about-brand">
                <img src={STUDIO_ICON} alt="" width={92} height={92} />
                <h2>{APP_NAME}</h2>
                {info && (
                  <span className="muted">
                    v{info.version} · {info.packaged ? "安装版" : "开发版"} · Electron {info.electron}
                  </span>
                )}
              </div>
              <div className="set-group"><UpdateRow status={update} /></div>
              <p className="set-hint">
                安装版在启动时和之后每 4 小时检查更新。即使已有待安装的版本，也可以再次检查，直接下载最新版本。更新会保留项目、对话和设置。由项目统筹管理的版本须获安装授权，工作室全部任务结束并连续空闲 30 秒后才会安装。
              </p>
            </section>
          </div>
        )}
      </div>
      {(saveError || (dirty && page !== "models")) && (
        <div className="settings-bar">
          {saveError ? <span role="alert" className="bad-text">保存失败，{saveError}</span> : <span>调度设置还没有保存</span>}
          {dirty && page !== "models" && (
            <button className="btn small primary" disabled={saving} onClick={saveAll}>
              保存
            </button>
          )}
        </div>
      )}
    </div>
  );
}
