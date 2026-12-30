import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentDef, Project, TransferImport, TransferPreview, TransferProgress } from "../../shared/types";
import { cleanError } from "./display";
import { GroupPresetEditor } from "./Settings";
import { WorkspaceIcon } from "./WorkspaceIcon";
import "./transfer.css";

const mao = window.mao;
export function size(bytes: number) {
  const unit = Math.min(4, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return +(bytes / 1024 ** unit).toFixed(1) + " " + ["B", "KB", "MB", "GB", "TB"][unit];
}

export function OptionalFiles({ files, selected, toggle }: {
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

type Props = {
  agents: AgentDef[];
  source?: Project;
  onClose: () => void;
  onImported: (project: Project) => void;
};

export function TransferDialog({ source, agents, onClose, onImported }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<TransferPreview>();
  const [withCode, setWithCode] = useState(true);
  const [selected, setSelected] = useState(new Set<string>());
  const [incoming, setIncoming] = useState<TransferImport>();
  const [folder, setFolder] = useState("");
  const [groupId, setGroupId] = useState("");
  const [creating, setCreating] = useState(false);
  const [done, setDone] = useState<Project | string>();
  const [error, setError] = useState("");
  const [progress, setProgress] = useState<TransferProgress | undefined>({ label: source ? "正在统计项目文件…" : "请选择交接包…" });
  const [cancelling, setCancelling] = useState(false);

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    const off = mao.onTransferProgress(update => setProgress(previous => previous && update));
    const open = async () => {
      if (source) setPreview(await mao.previewTransfer(source.id));
      else {
        const info = await mao.openTransfer();
        if (info) setIncoming(info);
        else onClose();
      }
    };
    open().catch(e => setError(cleanError(e))).finally(() => setProgress(undefined));
    return () => {
      off();
      element.close();
      void mao.cancelTransfer().catch(() => {});
    };
  }, []);

  // Keep the dialog open through rollback. If the final rename won a race
  // with cancellation, show the actual result instead of reporting a cancel.
  useEffect(() => {
    if (cancelling && !progress && !done) onClose();
  }, [cancelling, progress, done, onClose]);
  const close = () => {
    if (creating) return setCreating(false);
    if (!progress) return onClose();
    if (cancelling) return;
    setCancelling(true);
    mao.cancelTransfer().catch(e => { setCancelling(false); setError(cleanError(e)); });
  };
  const choose = async () => {
    setError("");
    try {
      const path = await mao.pickDir(folder || undefined);
      if (path) setFolder(path);
    } catch (e) { setError(cleanError(e)); }
  };
  const submit = async () => {
    setProgress({ label: source ? "正在导出…" : "正在导入…" });
    setError("");
    try {
      if (source) {
        const saved = await mao.exportTransfer(source.id, withCode, withCode ? [...selected] : []);
        if (saved) setDone(saved);
      } else setDone(await mao.importTransfer(folder, groupId || undefined));
    } catch (e) { setError(cleanError(e)); }
    finally { setProgress(undefined); }
  };
  const toggle = (path: string) => setSelected(old => {
    const next = new Set(old);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    return next;
  });
  const code = useMemo(() => preview?.optional.reduce((sum, item) =>
    sum + (selected.has(item.path) ? item.size : 0), preview.codeBytes) ?? 0, [preview, selected]);
  const title = source ? done ? "导出完成" : "导出交接包" : done ? "导入完成" : "导入交接包";
  const ready = !done && !progress && !creating && (preview || incoming);
  const blocked = incoming ? !folder || (incoming.missingGroups > 0 && !groupId) : withCode && !!preview?.codeError;
  return (
    <dialog ref={dialog} className="modal-bg transfer-bg" aria-label={title}
      onCancel={e => { e.preventDefault(); close(); }}
      onMouseDown={e => { if (e.target === e.currentTarget && !progress) close(); }}>
      <div className="modal transfer-dialog">
        <h3><WorkspaceIcon name={done ? "check" : source ? "upload" : "update"} size={19} />{title}</h3>
        <div className="transfer-body">
          {progress && <div role="status" className="field">
            {cancelling ? "正在取消…" : progress.label}
            <progress aria-label="交接进度" max={100} value={progress.percent} />
          </div>}
          {creating && incoming && <GroupPresetEditor agents={agents} group={{ id: "", name: "", lead: "", members: [] }}
            onClose={saved => {
              if (saved) {
                setIncoming({ ...incoming, groups: [...incoming.groups, saved] });
                setGroupId(saved.id);
              }
              setCreating(false);
            }} />}
          {ready && <>
            <div className="transfer-summary">
              <strong><bdi>{ready.name}</bdi></strong>
              <span>{ready.runs} 个对话</span>
              {preview && <><span>附件 {size(preview.attachmentBytes)}</span>
                <span>{preview.codeError ? "代码大小未知" : "代码约 " + size(code)}</span></>}
              {incoming && <span>{incoming.withCode ? "含代码" : "只带对话"} · {size(incoming.bytes)}</span>}
            </div>
            {preview && <>
              <div className="transfer-choices" role="radiogroup" aria-label="导出范围">
                <label><input type="radio" name="scope" checked={withCode} onChange={() => setWithCode(true)} />连代码一起带走</label>
                <label><input type="radio" name="scope" checked={!withCode} onChange={() => setWithCode(false)} />只带对话</label>
              </div>
              {!withCode && <div>保留历史和附件。请另行搬好代码，导入时选择对应的项目文件夹。</div>}
              {withCode && preview.codeError && <div className="modal-err">{preview.codeError}</div>}
              {withCode && preview.optional.length > 0 &&
                <OptionalFiles files={preview.optional} selected={selected} toggle={toggle} />}
              {withCode && preview.excluded.length > 0 && <div>默认排除 {preview.excluded.slice(0, 8).join("、")}{preview.excluded.length > 8 && " 等 " + preview.excluded.length + " 项"}</div>}
              <div>不带走工作室的账号、登录信息、API 密钥、权限、原始日志、浏览器和调度数据，也不带走外部程序的会话。</div>
            </>}
            {incoming && <>
              <div className="field">
                <span>{incoming.withCode ? "新建文件夹或选择空文件夹" : "请选择已放好代码的项目文件夹"}</span>
                <div className="row">
                  <div className="folderbox" title={folder}>{folder || <i>未选择</i>}</div>
                  <button className="btn" onClick={choose}>选择文件夹…</button>
                </div>
              </div>
              {incoming.missingGroups > 0 && (incoming.groups.length ? (
                <label className="field">本机缺少原工作组，请为 {incoming.missingGroups} 个对话选择工作组
                  <select aria-label="接续工作组" value={groupId} onChange={e => setGroupId(e.target.value)}>
                    <option disabled value="">选择工作组</option>
                    {incoming.groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                  </select>
                </label>
              ) : <div>本机还没有可用的工作组。请先 <button className="linkbtn transfer-new-group" onClick={() => setCreating(true)}>创建工作组</button>。</div>)}
              <div>权限将恢复为白名单。旧审批失效，未完成的对话会显示为已停止。</div>
            </>}
            {(withCode || incoming) && ready.warnings.map((message, i) => <div key={i} className="transfer-warning">{message}</div>)}
          </>}
          {done && (typeof done === "string" ? <>
            <div>把这个文件带到新电脑，在「新项目」旁选择「导入交接包」。</div>
            <div className="folderbox">{done}</div>
            <strong>接下来请只在一台电脑上继续，两边都改不会自动合并。</strong>
          </> : <>
            <div className="folderbox">{done.folder}</div>
            <div>打开原来的对话，发送「继续」。组长会自动收到接续说明。项目依赖需要在本机重新安装。</div>
          </>)}
        </div>
        {ready && <div className="transfer-warning"><WorkspaceIcon name="warn" size={16} />
          {preview ? "交接包未加密。对话、附件" + (withCode ? "、代码和 Git 历史" : "") + "可能含有私人内容。" : "请只导入来源可信的交接包。"}
        </div>}
        {!progress && error && <div className="modal-err" role="alert">{error}</div>}
        {!creating && <div className="modal-actions">
          {done ? (
            <button className="btn primary" onClick={() => typeof done === "string" ? onClose() : onImported(done)}>
              {typeof done === "string" ? "完成" : "打开项目"}
            </button>
          ) : <>
            <button className="btn" onClick={close} disabled={cancelling}>{progress || ready ? "取消" : "关闭"}</button>
            {ready && <button className="btn primary" onClick={submit} disabled={blocked}>{source ? "导出…" : "导入"}</button>}
          </>}
        </div>}
      </div>
    </dialog>
  );
}
