import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AgentDef, Project, TransferPreview } from "../../shared/types";
import { ongoing, type DevicePreview, type Handoff, type HandoffState, type Peer, type ReceivePlan, type SharedProject } from "../../shared/handoff";
import { GroupPresetEditor } from "./Settings";
import { cleanError } from "./display";
import { WorkspaceIcon } from "./WorkspaceIcon";
import "./transfer.css";
import "./handoff.css";

const mao = window.mao;
const os = { darwin: "macOS", win32: "Windows", linux: "Linux" };
const tools: Record<string, string> = { node: "Node.js", xcode: "Xcode", python: "Python", rust: "Rust", dotnet: ".NET", go: "Go", java: "Java" };
const system = (peer: Peer) => [[peer.platform && os[peer.platform], peer.systemVersion].filter(Boolean).join(" "),
  peer.arch, peer.version && "工作室 " + peer.version].filter(Boolean).join(" · ");
const when = (time: number) => new Date(time).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const current = (state: HandoffState) => state.devices.find(d => d.current);
export function ownerName(state: HandoffState, project: SharedProject) {
  const peer = state.devices.find(d => d.profileId === project.owner);
  return peer?.current ? "这台设备" : peer?.name ?? project.ownerName ?? state.jobs.find(j => j.projectId === project.id && j.status === "done")?.targetName ?? "其他设备";
}
export function localVersion(state: HandoffState, localId?: string) {
  const link = state.links.find(l => l.localId === localId);
  const cloud = state.projects.find(p => p.id === link?.projectId);
  const stale = !!cloud && (link?.revision !== cloud.revision || cloud.owner !== current(state)?.profileId);
  const sending = cloud && state.jobs.some(j => j.projectId === cloud.id && j.source === current(state)?.id && ongoing(j.status));
  return { cloud, stale, sending, link };
}

function size(bytes: number) {
  const unit = Math.min(4, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return +(bytes / 1024 ** unit).toFixed(1) + " " + ["B", "KB", "MB", "GB", "TB"][unit];
}

function OptionalFiles({ files, selected, toggle }: {
  files: TransferPreview["optional"];
  selected: Set<string>;
  toggle: (path: string) => void;
}) {
  // An ignored dependency tree may contain thousands of files. Bound the
  // initial render and keep every file selectable by name.
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(50);
  const filtered = useMemo(() => {
    const term = query.toLowerCase().trim();
    const list = term ? files.filter(f => f.path.toLowerCase().includes(term)) : files;
    return [...list.filter(f => f.secret), ...list.filter(f => !f.secret)];
  }, [files, query]);
  return (
    <details className="transfer-files" open={files.length <= 6}>
      <summary>可选文件 · 已选 {selected.size} / {files.length} 项</summary>
      {files.length > 12 && <input type="search" aria-label="搜索可选文件" placeholder="搜索文件名或路径" value={query}
        onChange={event => { setQuery(event.target.value); setLimit(50); }} />}
      <div className="transfer-list">
        {filtered.slice(0, limit).map(file => (
          <label key={file.path}>
            <input type="checkbox" checked={selected.has(file.path)} onChange={() => toggle(file.path)} />
            <bdi>{file.path}</bdi>
            {file.secret && <span className="transfer-secret"><WorkspaceIcon name="key" size={13} />可能含密钥</span>}
            <span className="transfer-size">{size(file.size)}</span>
          </label>
        ))}
        {!filtered.length && <span>没有匹配的文件</span>}
        {filtered.length > limit && <button className="linkbtn" onClick={() => setLimit(n => n + 50)}>显示更多</button>}
      </div>
    </details>
  );
}

function Sheet({ title, children, close, busy, error, actions }: {
  title: string; children: ReactNode; close: () => void; busy?: boolean; error: string; actions: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="modal-bg transfer-bg" aria-label={title}
    onKeyDown={e => { if (e.key === "Escape") e.stopPropagation(); }}
    onCancel={e => { e.preventDefault(); close(); }}
    onMouseDown={e => { if (e.target === e.currentTarget && !busy) close(); }}>
    <div className="modal transfer-dialog device-dialog">
      <h3><WorkspaceIcon name="devices" size={20} />{title}</h3>
      <div className="transfer-body">{children}</div>
      {error && <div className="modal-err" role="alert">{error}</div>}
      {actions && <div className="modal-actions">{actions}</div>}
    </div>
  </dialog>;
}

export function SendProject({ project, state, onClose }: { project: Project; state: HandoffState; onClose: () => void }) {
  const [peer, setPeer] = useState<Peer>();
  const [preview, setPreview] = useState<DevicePreview>();
  const [withCode, setCode] = useState(true);
  const [selected, select] = useState(new Set<string>());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [consent, setConsent] = useState(false);
  const [cancel, setCancel] = useState(false);
  const shared = !!localVersion(state, project.id).cloud;
  const peers = state.devices.filter(d => !d.current && (!d.profileId || d.profileId !== current(state)?.profileId));
  const refresh = () => mao.getHandoffs(true).catch(e => setError(cleanError(e)));
  const pick = async (d: Peer) => {
    setBusy("正在检查项目文件");
    setError("");
    setPeer(d);
    setConsent(false);
    select(new Set());
    try {
      const view = await mao.previewHandoff(project.id, d.id);
      setPreview(view);
      setCode(true);
    } catch (e) { setError(cleanError(e)); }
    finally { setBusy(""); }
  };
  const send = async () => {
    setBusy("正在准备交接包");
    setError("");
    try { await mao.sendHandoff(project.id, peer!.id, withCode, [...selected]); onClose(); }
    catch (e) { setError(cleanError(e)); }
    finally { setBusy(""); }
  };
  const close = () => {
    if (!busy) return onClose();
    setCancel(true);
    void mao.cancelHandoff().then(onClose, e => { setCancel(false); setError(cleanError(e)); });
  };
  const extra = preview?.optional.reduce((n, f) => n + (selected.has(f.path) ? f.size : 0), 0) ?? 0;
  const warnings = withCode ? preview?.warnings ?? [] : [];
  const needsConsent = warnings.some(w => /不会带走|跳过|历史带不走|疑似密钥|显示为删除/.test(w)) ||
    (withCode && preview?.optional.some(f => f.secret && selected.has(f.path)));
  const blocked = withCode && !!preview?.codeError || (needsConsent && !consent) || state.offline;
  return <Sheet title={preview ? "确认转移内容" : "转移到设备"} close={close} busy={!!busy} error={error}
    actions={<>
      {!!peer && !busy && <button className="btn ghost" onClick={() => { setPreview(undefined); setPeer(undefined); setError(""); }}>重选设备</button>}
      <button className="btn" disabled={cancel} onClick={close}>取消</button>
      {preview && !busy && <button className="btn primary" data-command="offer" disabled={blocked} onClick={send}>打包并通知对方</button>}
    </>}>
    <div className="handoff-title"><bdi>{project.name}</bdi>{peer && <><WorkspaceIcon name="forward" size={16} /><bdi>{peer.name} · {peer.profileId?.slice(0, 6)}</bdi></>}</div>
    {busy ? <div className="field" role="status">{cancel ? "正在取消" : state.progress?.label || busy}
      <progress max={100} value={state.progress?.percent} aria-label="打包进度" /></div>
    : !preview ? <>
      <div className="handoff-line">选择同一账号下在线的设备<button className="linkbtn" onClick={refresh}>刷新设备</button></div>
      {peers.map(d => <button key={d.id} className="peer-choice" disabled={!d.online || state.offline} onClick={() => void pick(d)}>
        <WorkspaceIcon name="devices" size={20} />
        <span><b>{d.name || "未命名设备"} {d.profileId && "· " + d.profileId.slice(0, 6)}</b><small>{[d.host !== d.name && d.host, system(d)].filter(Boolean).join(" · ")}</small>
          <small>{d.online ? (d.git ? "可恢复 Git 历史" : "未检测到 Git") : d.seen && "上次在线 " + when(d.seen)}</small></span>
        <em>{d.online ? "在线" : d.handoff !== 1 ? "需更新" : "离线"}</em>
      </button>)}
      {!peers.some(d => d.online) && <div className="transfer-files">请在另一台电脑上打开工作室 2.8.0 或更新版本，登录同一账号，再刷新设备。</div>}
      <div>对方确认后才发送加密内容。两台设备都需在线，中途断线可以续传。发送端保留原件。</div>
    </> : <>
      {peer && <div>{system(peer)}</div>}
      <div className="handoff-stats">
        <span><strong>{preview.runs} 个对话</strong>含归档</span>
        <span><strong>{preview.attachments} 个附件</strong>{size(preview.attachmentBytes)}</span>
        <span><strong>{withCode ? preview.codeError ? "无法打包" : size(preview.codeBytes + extra) : "不发送"}</strong>项目文件</span>
      </div>
      <div className="transfer-choices" role="radiogroup" aria-label="转移范围">
        <label><input type="radio" name="scope" checked={withCode} onChange={() => setCode(true)} />包含项目文件</label>
        <label><input type="radio" name="scope" checked={!withCode} onChange={() => setCode(false)} />只带对话和附件</label>
      </div>
      {withCode && preview.codeError ? <div className="modal-err">{preview.codeError}</div> :
        <div>打包前共约 {size(preview.historyBytes + preview.attachmentBytes + (withCode ? preview.codeBytes + extra : 0))}。
          {withCode ? "接收端解包预计需要 " + size(preview.localBytes + preview.workBytes + extra) + "，另需暂存交接包。"
            : "接收时请在另一台设备选择已备好项目文件的文件夹。"}</div>}
      {withCode && !!preview.optional.length && <OptionalFiles files={preview.optional} selected={selected} toggle={path => {
        const next = new Set(selected);
        if (next.has(path)) next.delete(path); else next.add(path);
        select(next);
        setConsent(false);
      }} />}
      {withCode && !!preview.excluded.length && <details><summary>默认排除 {preview.excluded.length} 项</summary>
        <div className="transfer-list">{preview.excluded.map((name, i) => <div key={i}><bdi>{name}</bdi></div>)}</div></details>}
      {warnings.map((w, i) => <div className="transfer-warning" key={i}>{w}</div>)}
      {needsConsent && <label><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} />我已核对文件取舍和敏感内容</label>}
      {!shared && <div>发送时会开启「在我的设备上显示」，同步项目名、设备、交接版本和更新时间。</div>}
      <div>接收方确认后加密传输。请核对历史和附件中的私人内容。发送后新增的改动不会自动合并。</div>
    </>}
  </Sheet>;
}

export function ReceiveProject({ job, agents, onClose }: { job: Handoff; agents: AgentDef[]; onClose: () => void }) {
  const [plan, setPlan] = useState<ReceivePlan>();
  const [group, setGroup] = useState("");
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const s = job.summary;
  const reload = async (folder?: string, preferred?: string) => {
    setBusy(true); setError("");
    try {
      const fresh = await mao.planHandoff(job.id, folder);
      setPlan(fresh);
      setGroup(fresh.groups.find(g => g.id === (preferred || group))?.id ?? fresh.groups[0]?.id ?? "");
    } catch (e) { setError(cleanError(e)); }
    finally { setBusy(false); }
  };
  useEffect(() => { void reload(); }, [job.id]);
  const choose = async () => {
    try {
      const folder = await mao.pickDir(plan?.folder || undefined);
      if (folder) await reload(folder);
    } catch (e) { setError(cleanError(e)); }
  };
  const accept = async () => {
    setBusy(true);
    try { await mao.acceptHandoff(job.id, plan!.folder, group || undefined); onClose(); }
    catch (e) { setError(cleanError(e)); }
    finally { setBusy(false); }
  };
  const close = () => { if (creating) setCreating(false); else if (!busy) onClose(); };
  return <Sheet title="接收项目" close={close} busy={busy} error={error || plan?.error || ""}
    actions={!creating && <>
      <button className="btn" onClick={close} disabled={busy}>稍后处理</button>
      <button className="btn primary" data-command="accept" onClick={accept}
        disabled={busy || !plan?.folder || !!plan.error || (!!s.runs && !group)}>确认接收</button>
    </>}>
    {creating ? <GroupPresetEditor agents={agents} group={{ id: "", name: "", lead: "", members: [] }}
      onClose={saved => { setCreating(false); if (saved) void reload(plan?.folder || undefined, saved.id); }} /> : <>
      <div className="transfer-summary"><strong>{job.name}</strong>
        <span>来自 {job.sourceName} · {job.from.slice(0, 6)} · 第 {job.revision} 版</span><span>{os[job.platform]} · {job.arch}</span></div>
      <div className="handoff-stats"><span><strong>{s.runs} 个对话</strong>含归档</span>
        <span><strong>{s.attachments} 个附件</strong>{s.withCode ? "包含项目文件" : "不含项目文件"}</span>
        <span><strong>{size(job.bytes)}</strong>加密传输</span></div>
      {plan && <>
        <div className="field"><span>{s.withCode ? "接收到新文件夹或空文件夹" : "选择已备好项目文件的本机文件夹"}</span>
          <div className="row"><div className="folderbox" title={plan.folder}>{plan.folder || "未选择"}</div>
            <button className="btn" onClick={choose}>选择文件夹…</button></div></div>
        {plan.warning && <div className="transfer-warning">{plan.warning}</div>}
        {plan.conflicts.map(p => <div key={p.folder}>本机已有「{p.name}」{p.revision && " · 第 " + p.revision + " 版"}<br /><bdi>{p.folder}</bdi></div>)}
        {plan.freeLocal !== undefined && <div>临时交接包 {size(job.bytes)}，对话与附件约 {size(s.localBytes)}
          {s.withCode && "，项目文件约 " + size(s.workBytes)}。<br />
          {plan.sharedDisk ? "该磁盘可用 " + size(plan.freeLocal) : "数据盘可用 " + size(plan.freeLocal) + "，项目盘可用 " + size(plan.freeWork || 0)}</div>}
        {!!s.runs && <div className="field"><div className="handoff-line">本机没有原工作组时使用
          <button className="linkbtn transfer-new-group" onClick={() => setCreating(true)}>创建工作组</button></div>
          {!!plan.groups.length && <select value={group} aria-label="接续工作组" onChange={e => setGroup(e.target.value)}>
            {plan.groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>}</div>}
      </>}
      {!!s.tools.length && <div>项目可能需要 {s.tools.map(t => tools[t] || t).join("、")}。请在本机重新安装依赖。</div>}
      {!!s.omitted && <div>发送方未带走 {s.omitted} 项默认排除或未勾选的内容。</div>}
      <div>仅接收自己确认过的项目。本机会校验全部文件，不自动运行脚本。旧审批失效，权限恢复为白名单。</div>
    </>}
  </Sheet>;
}

export function ForgetProject({ project, onClose }: { project: SharedProject; onClose: () => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try { await mao.forgetProject(project.id, project.revision); onClose(); }
    catch (e) { setError(cleanError(e)); setBusy(false); }
  };
  return <Sheet title="停止同步项目信息" close={() => { if (!busy) onClose(); }} error={error} actions={<>
    <button className="btn" disabled={busy} onClick={onClose}>取消</button>
    <button className="btn primary" disabled={busy} onClick={submit}>停止同步</button>
  </>}>
    <div>从账号移除「{project.name}」的名称、工作设备、版本和交接记录。每台设备上的项目、对话和附件都会保留。</div>
  </Sheet>;
}

export function DevicePanel({ state, locals, agents, forget, error }: {
  state: HandoffState; locals: Project[]; agents: AgentDef[]; forget: (p: SharedProject) => void; error: (text: string) => void;
}) {
  const [receiving, setReceiving] = useState<Handoff>();
  const [updating, setUpdating] = useState(false);
  const [history, setHistory] = useState(false);
  const me = current(state);
  const active = state.jobs.find(j => ongoing(j.status));
  const others = state.projects.filter(p => !state.links.some(l => l.projectId === p.id &&
    l.revision === p.revision && locals.some(local => local.id === l.localId) && p.owner === me?.profileId));
  const refresh = async () => {
    setUpdating(true); error("");
    try { await mao.getHandoffs(true); }
    catch (e) { error(cleanError(e)); }
    finally { setUpdating(false); }
  };
  const cancel = async (job: Handoff) => {
    error(""); setUpdating(true);
    try { await mao.cancelHandoff(job.id); }
    catch (e) { error(cleanError(e)); }
    finally { setUpdating(false); }
  };
  const jobs = history ? state.jobs : [active || state.jobs[0]].filter(Boolean);
  return <>
    <h2><WorkspaceIcon name="devices" size={17} />跨设备转移
      <button className="action-minor" disabled={updating} onClick={refresh}><WorkspaceIcon name="refresh" size={14} />刷新</button></h2>
    <p className="cc-note">勾选后，账号会同步项目名、工作设备、版本和更新时间。对话、附件和文件仅在双方确认转移后发送。</p>
    {state.error && <div className="cc-error" role="alert">{state.error}</div>}
    {jobs.map(job => {
      const incoming = job.target === me?.id;
      const requested = incoming && job.status === "offered";
      const running = ongoing(job.status);
      const label = {
        offered: incoming ? "待你确认" : "等待对方确认",
        sending: state.progress?.label ?? (incoming ? "正在接收" : "正在发送"),
        installing: incoming ? "正在导入" : "等待接收回执",
        done: incoming ? "已接收" : "对方已接收",
        failed: "转移失败", cancelled: "已取消", expired: "已过期",
      }[job.status];
      return <article key={job.id} className={"cc-row handoff-job" + (running ? " pending" : "")} data-status={job.status}
        data-kind={running ? "waiting" : job.status === "done" ? "done" : "failed"}>
        <div className="cc-main">
          <div className="cc-name"><b>{job.name}</b><span>{incoming ? "来自 " + job.sourceName : "发往 " + job.targetName}</span></div>
          <div className="cc-state"><b>{label}</b><span>{job.summary.runs} 个对话 · {job.summary.attachments} 个附件 · {size(job.bytes)} · {when(job.updatedAt)}</span></div>
          {job.status === "sending" && <progress max={100} value={state.progress?.percent} aria-label="项目转移进度" />}
          {job.status === "offered" && !incoming && <small>请在接收设备的控制中心确认。双方保持在线，24 小时内未处理会自动取消。</small>}
          {job.status === "done" && <small>{incoming ? "可从左侧项目列表打开原对话，发送「继续」。" : "本机保留旧副本，请在接收设备上继续。"}</small>}
        </div>
        <div className="cc-side">
          {running && job.status !== "installing" && <button className="action-minor" disabled={updating} onClick={() => void cancel(job)}>{requested ? "拒绝" : "取消转移"}</button>}
          {requested && <button className="btn small primary" disabled={updating} data-command="receive" onClick={() => setReceiving(job)}>查看并接收</button>}
        </div>
      </article>;
    })}
    {state.jobs.length > 1 && <button className="action-minor handoff-history" onClick={() => setHistory(!history)}>{history ? "收起记录" : "查看最近 7 天的交接记录"}</button>}
    {!!others.length && <>
      <h2>账号中的其他项目 <span>{others.length}</span></h2>
      {others.map(p => <article key={p.id} className="cc-row">
        <div className="cc-main">
          <div className="cc-name"><b>{p.name}</b></div>
          <div className="cc-state"><span>当前在 {ownerName(state, p)} · 第 {p.revision} 版 · {when(p.updatedAt)} 更新</span></div>
        </div>
        <div className="cc-side"><button className="action-minor" disabled={active?.projectId === p.id} onClick={() => forget(p)}>停止同步</button></div>
      </article>)}
      <p className="cc-note">要在本机接着做，请从当前工作设备发起转移。</p>
    </>}
    <h2>本机项目 <span>{locals.length}</span></h2>
    {receiving && active?.id === receiving.id && active.status === "offered" &&
      <ReceiveProject job={receiving} agents={agents} onClose={() => setReceiving(undefined)} />}
  </>;
}

export function FolderSharing({ state, project, forget, error }: {
  state: HandoffState; project: Project; forget: (p: SharedProject) => void; error: (text: string) => void;
}) {
  const { cloud, stale, link } = localVersion(state, project.id);
  const [changing, setChanging] = useState(false);
  const toggle = async () => {
    if (cloud) return forget(cloud);
    error(""); setChanging(true);
    try { await mao.shareProject(project.id); } catch (e) { error(cleanError(e)); }
    finally { setChanging(false); }
  };
  return <div className="handoff-local">
    {stale && cloud ? <span className="handoff-old">本机第 {link?.revision} 版 · 当前工作设备为 {ownerName(state, cloud)}</span> : <>
      <label><input type="checkbox" data-command="share" checked={!!cloud} disabled={changing || state.offline ||
        (!!cloud && state.jobs.some(j => j.projectId === cloud.id && ongoing(j.status)))} onChange={toggle} />在我的设备上显示</label>
      {cloud && <span>第 {cloud.revision} 版 · {when(cloud.updatedAt)} 更新</span>}
    </>}
  </div>;
}
