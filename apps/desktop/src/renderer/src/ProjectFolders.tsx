import { useEffect, useMemo, useRef, useState } from "react";
import { ongoing, type HandoffState, type SharedProject } from "../../shared/handoff";
import { DevicePanel, FolderSharing, ForgetProject, localVersion, SendProject } from "./DeviceTransfer";
import type { AgentDef, FolderChoice, Project, RunMeta, TransferProgress } from "../../shared/types";
import { cleanError } from "./display";
import { WorkspaceIcon } from "./WorkspaceIcon";
import "./transfer.css";

const mao = window.mao;

/** Give one project another folder. Its conversations, attachments and settings stay. */
function FolderDialog({ project, missing, onClose }: { project: Project; missing: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [choices, setChoices] = useState<FolderChoice[]>([]);
  const [picked, setPicked] = useState(0);
  const [progress, setProgress] = useState<TransferProgress>();
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<FolderChoice>();
  // The project itself changes as soon as this is done.
  const [old] = useState(project.folder);
  const choice = choices[picked];

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    const off = mao.onTransferProgress(update => setProgress(previous => previous && update));
    return () => { off(); element.close(); };
  }, []);

  const pick = async () => {
    try {
      const folder = await mao.pickDir(missing ? undefined : old);
      if (!folder) return;
      setError("");
      setChoices([]);
      setPicked(0);
      setChoices(await mao.folderChoices(project.id, folder));
    } catch (e) { setError(cleanError(e)); }
  };
  const submit = async () => {
    setProgress({ label: "正在更改…" });
    setError("");
    try {
      await mao.relocateProject(project.id, choice);
      setDone(choice);
    } catch (e) { setError(cleanError(e)); }
    finally { setProgress(undefined); setCancelling(false); }
  };
  const close = () => {
    if (!progress) return onClose();
    setCancelling(true);
    mao.cancelTransfer().catch(e => { setCancelling(false); setError(cleanError(e)); });
  };
  const text = (c: FolderChoice) => c.copy
    ? <span>把现有文件复制到 <bdi>{c.folder}</bdi><small>原文件夹保留，不会删除</small></span>
    : <span>直接使用 <bdi>{c.folder}</bdi> 里的文件<small>不复制，也不移动任何文件</small></span>;
  return (
    <dialog ref={dialog} className="modal-bg transfer-bg" aria-label="更改项目文件夹"
      // Esc closes this dialog and not the page behind it.
      onKeyDown={e => { if (e.key === "Escape") e.stopPropagation(); }}
      onCancel={e => { e.preventDefault(); close(); }}
      onMouseDown={e => { if (e.target === e.currentTarget && !progress) onClose(); }}>
      <div className="modal transfer-dialog">
        <h3><WorkspaceIcon name={done ? "check" : "folder"} size={19} />{done ? "已更改" : "更改项目文件夹"}</h3>
        <div className="transfer-body">
          <div className="transfer-summary"><strong><bdi>{project.name}</bdi></strong></div>
          {progress ? <div role="status" className="field">
            {cancelling ? "正在取消…" : progress.label}
            <progress aria-label="进度" max={100} value={progress.percent} />
          </div> : done ? <>
            <div className="folderbox">{done.folder}</div>
            <div>对话都还在。下次发消息时，组长会收到新位置和接续说明。</div>
            {done.copy && <div>原文件夹没有动，还在 <bdi>{old}</bdi>。确认新位置没问题后，可以自己删掉。</div>}
          </> : <>
            <div className="field"><span>现在的文件夹</span>
              <div className="folderbox" title={old}>{old}</div>
            </div>
            {missing && <div className="transfer-warning">这个文件夹已经不在原处。选它现在的位置，就能接着用。</div>}
            <div className="field"><span>新的文件夹</span>
              <div className="row">
                <div className="folderbox" title={choice?.folder}>{choice?.folder ?? <i>未选择</i>}</div>
                <button className="btn" onClick={() => void pick()}>选择文件夹…</button>
              </div>
            </div>
            {choices.length > 1 && <div className="transfer-options" role="radiogroup" aria-label="怎样处理现有文件">
              {choices.map((c, i) => <label key={i}>
                <input type="radio" name="folder-choice" checked={i === picked} onChange={() => setPicked(i)} />{text(c)}</label>)}
            </div>}
            {choices.length === 1 && <div className="transfer-options">{text(choices[0])}</div>}
          </>}
        </div>
        {error && !progress && <div className="modal-err" role="alert">{error}</div>}
        <div className="modal-actions">
          {done ? <button className="btn primary" onClick={onClose}>完成</button> : <>
            <button className="btn" disabled={cancelling} onClick={close}>取消</button>
            {!progress && <button className="btn primary" disabled={!choice} onClick={() => void submit()}>更改</button>}
          </>}
        </div>
      </div>
    </dialog>
  );
}

/** Where every project lives, with the lost ones first. */
export function ProjectFolders({ projects, runs, devices, agents, focus }: {
  projects: Project[]; runs: RunMeta[]; devices?: HandoffState; agents: AgentDef[]; focus?: string;
}) {
  const [sending, setSending] = useState<Project>();
  const [forget, setForget] = useState<SharedProject>();
  const [problem, setProblem] = useState("");
  const focusRow = useRef<HTMLElement>(null);
  useEffect(() => {
    if (devices) void mao.getHandoffs(true).catch(e => setProblem(cleanError(e)));
    if (focus) requestAnimationFrame(() => focusRow.current?.scrollIntoView({ block: "center" }));
  }, [focus]);
  const [found, setFound] = useState<Record<string, boolean>>({});
  const [error, setError] = useState("");
  const [changing, setChanging] = useState<Project>();
  useEffect(() => {
    let gone = false;
    const check = () => mao.projectFolders().then(result => { if (!gone) { setFound(result); setError(""); } }, e => { if (!gone) setError(cleanError(e)); });
    void check();
    // The user may have been moving folders in Finder.
    window.addEventListener("focus", check);
    return () => { gone = true; window.removeEventListener("focus", check); };
  }, [projects]);
  const lost = (p: Project) => found[p.id] === false;
  const list = useMemo(() => [...projects].sort((a, b) => Number(lost(b)) - Number(lost(a))), [projects, found]);
  const busy = useMemo(() => new Set(runs.filter(r => r.status === "running").map(r => r.projectId)), [runs]);
  return (
    <section className="cc-group cc-folders" aria-label="项目文件夹">
      {devices && <DevicePanel state={devices} locals={projects} agents={agents} forget={setForget} error={setProblem} />}
      {problem && <div className="cc-error" role="alert">{problem}</div>}
      <p className="cc-note">更改本机文件夹会保留对话、附件和设置。{!devices && "登录工作室账号后，可将项目转移到其他设备。"}</p>
      {error && <div className="cc-error" role="alert">读取文件夹失败：{error}</div>}
      {list.map(p => (
        <article key={p.id} data-local={p.id} ref={focus === p.id ? focusRow : undefined} className={"cc-row" + (p.id === focus ? " handoff-focus" : "")} data-kind={lost(p) ? "failed" : "folder"} aria-label={p.name}>
          <div className="cc-main">
            <div className="cc-name"><b title={p.name}>{p.name}</b></div>
            <div className="cc-state">{lost(p) && <b>找不到这个文件夹</b>}<span title={p.folder}>{p.folder}</span>
              {busy.has(p.id) && <small>有对话正在运行，结束后可以更改</small>}</div>
            {devices && <FolderSharing state={devices} project={p} forget={setForget} error={setProblem} />}
          </div>
          <div className="cc-side">
            {!lost(p) && <button className="action-minor" onClick={() => void mao.openPath(p.folder)}>打开</button>}
            {devices && !localVersion(devices, p.id).stale && <button className="btn small" data-command="send"
              disabled={busy.has(p.id) || devices.jobs.some(j => ongoing(j.status))} onClick={() => setSending(p)}>转移到设备</button>}
            <button className={"btn small" + (lost(p) ? " primary" : "")} data-command="folder" disabled={busy.has(p.id)} onClick={() => setChanging(p)}>更改位置</button>
          </div>
        </article>
      ))}
      {sending && devices && <SendProject project={sending} state={devices} onClose={() => setSending(undefined)} />}
      {forget && <ForgetProject project={forget} onClose={() => setForget(undefined)} />}
      {changing && <FolderDialog project={changing} missing={lost(changing)} onClose={() => setChanging(undefined)} />}
    </section>
  );
}
