import { Component, Fragment, memo, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import DOMPurify from "dompurify";
import { PERMISSIONS } from "../../shared/types";
import { APP_NAME } from "../../shared/brand";
import { projectFolderError } from "../../shared/workspace";
import { DEFAULT_OPTS, catalogEfforts, modelChoice, savedModelOptions, setModelChoice } from "../../shared/models";
import { ModelCatalogs, claudeFamilies, claudeModelName, toolDefault, useModelCatalogs } from "./modelCatalogs";
import { glmEffort, glmEfforts, glmModelLabel, glmPackModel, glmPackPriority, nextGlmChange } from "../../shared/glm";
import { providerFor } from "../../shared/providers";
import { shown } from "./privacy";
import { renderMarkdown } from "./markdown";
import { previewOf, stageInput } from "./attachments";
import { MAX_COUNT } from "../../shared/attachmentLimits";
import { LEGACY_GROUP_ID, newGroupId, resolveGroup, savedGroups } from "../../shared/groups";
import type {
  Permission,
  WorkGroup,
  Activity,
  AgentDef,
  Attachment,
  AuthInfo,
  Settings,
  StageResult,
  Board,
  EnvStatus,
  GroupPresets,
  MaoApi,
  PathGrant,
  Project,
  Quota,
  RunEvent,
  RunMeta,
  RunOptions,
  PathCheck,
} from "../../shared/types";
import { ActivityIcon, Avatar, Brand, IS_MAC, PresenceAvatar, STUDIO_ICON, STATUS_TEXT, Ticking, acc, cleanError, useQuotaExpiry } from "./display";
import { DispatchPanel } from "./DispatchPanel";
import { reveal } from "./DispatchTasks";
import { duration, useActions } from "./ActionCenter";
import { emptyHandoffs, type HandoffState } from "../../shared/handoff";
import { localVersion, ownerName } from "./DeviceTransfer";
import { ControlCenter, type ControlPage } from "./ControlCenter";
import { managedGroup, useCoordination, withCoordination } from "./useCoordination";
import { LEAD, PORTRAIT, teamPicture } from "./teamPicture";
import { deniedCommand as isDenied, type ActionItem, type ActionKind } from "../../shared/actions";
import { PresenceContext, presence } from "./presence";
import { AgentLogo } from "./AgentLogo";
import { SettingsPage } from "./Settings";
import { AccountAvatar, AccountPage } from "./AccountPage";
import type { AccountStatus } from "../../shared/account";
import { WorkspaceIcon } from "./WorkspaceIcon";
import { TransferDialog } from "./TransferDialog";
import { shortToolName, TOOL_LABEL, summarizeToolGroup } from "./toolActivity";
import { useUpdateStatus } from "./useUpdateStatus";
import { inProgress, progress, splitProjects } from "./progress";
import { useUnseen } from "./useUnseen";
import { ComposerInput } from "./ComposerInput";
import { groupReplies, stripVerdict, type ChatTool, type ChatItem, type ChatRow } from "./chatReplies";
import { latestSuggestions } from "../../shared/suggestions";
import { EffortPicker, agentEfforts, claudeEfforts, codexEfforts, effortName } from "./EffortPicker";
import {
  AGENT_ORDER,
  allWork,
  deriveCards,
  deriveTasks,
  dispatchUsage,
  reviewSummary,
  taskState,
  waitText,
  leadWaiting,
  fmtSec,
  usageLabel,
  turnUsageDetails,
  setRegistry,
  who,
} from "./derive";

declare global {
  interface Window {
    mao: MaoApi;
  }
}
const mao = window.mao;

type Who = string;
/** Editing is the usual case and shows in the number of files. */
const DELEGATE_MODE: Record<string, string> = { "read-only": "只读", discuss: "讨论" };
const DELEGATE_STATUS: Record<string, string> = { timeout: "超时", spawn_error: "启动失败", error: "出错", failed: "失败", cancelled: "已取消" };

/** 局部标注 on a reply: queued for the next message (sent = already sent, shown muted). */
interface Annot {
  id: string;
  runId: string;
  seq: number;
  quote: string;
  note: string;
  sent?: boolean;
}

/** The DOM range of `quote` inside `root` (first match, across text nodes; whitespace-insensitive). */
function findRange(root: Element, quote: string): Range | null {
  const nodes: Text[] = [];
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) nodes.push(n as Text);
  // flatten without whitespace, remember where each char came from
  const map: { n: Text; i: number }[] = [];
  let flat = "";
  for (const n of nodes)
    for (let i = 0; i < n.data.length; i++)
      if (!/\s/.test(n.data[i])) {
        flat += n.data[i];
        map.push({ n, i });
      }
  const q = quote.replace(/\s+/g, "");
  const at = q ? flat.indexOf(q) : -1;
  if (at < 0) return null;
  const a = map[at];
  const b = map[at + q.length - 1];
  const r = document.createRange();
  r.setStart(a.n, a.i);
  r.setEnd(b.n, b.i + 1);
  return r;
}

/** Copy to the clipboard as shown on screen (user-name paths redacted), with a short 「已复制」 toast. */
async function copyText(t: string) {
  try {
    await navigator.clipboard.writeText(shown(t));
    toast("已复制");
  } catch {
    toast("复制失败");
  }
}
function toast(msg: string, ms = 1100) {
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.classList.add("out"), ms);
  setTimeout(() => el.remove(), ms + 400);
}

// memo: a long chat re-renders on every new event; unchanged messages skip markdown and DOM work
const Md = memo(function Md({ text, runId }: { text: string; runId: string }) {
  const html = useMemo(() => DOMPurify.sanitize(renderMarkdown(text)), [text]);
  const ref = useRef<HTMLDivElement>(null);
  // a 「复制」 button on every code block
  useEffect(() => {
    for (const pre of Array.from(ref.current?.querySelectorAll("pre") ?? [])) {
      if (pre.querySelector(".code-copy")) continue;
      const b = document.createElement("button");
      b.className = "code-copy";
      b.textContent = "复制";
      b.onclick = (e) => {
        e.stopPropagation();
        copyText(pre.querySelector("code")?.textContent ?? pre.textContent ?? "");
      };
      pre.appendChild(b);
    }
  }, [html]);
  // Links open in the system browser (the main process also blocks navigating this window away), files in their own app.
  const onClick = (e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href") ?? "";
    if (a.dataset.file) mao.openFileLink(runId, a.dataset.file).catch(cleanError).then((note) => note && toast(note, 3000));
    else if (/^(https?|mailto):/i.test(href)) mao.openLink(href);
  };
  return <div className="md" ref={ref} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
});

function timeLabel(ts: number) {
  const d = new Date(ts);
  const hm = d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** When a message was sent: short, the full date and time on hover. */
const MsgTime = ({ t }: { t?: number }) =>
  t ? (
    <time className="msg-time" dateTime={new Date(t).toISOString()} title={new Date(t).toLocaleString("zh-CN", { year: "numeric", month: "long", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" })}>
      {timeLabel(t)}
    </time>
  ) : null;

function savedUsageLabel(r: RunMeta) {
  const counts = Object.values(r.tokens ?? {});
  const missing = Object.values(r.missingUsage ?? {}).reduce((a, b) => a + b, 0);
  if (!counts.length && !missing) return "";
  return usageLabel(counts.length ? counts.reduce((a, b) => a + b, 0) : undefined, missing);
}

/** Rules that allow a command: one per program in it (cd x && docker build … → Bash(cd:*), Bash(docker:*)). */
function commandRules(tool: string, cmd: string): { rules: string[]; names: string[] } {
  const names: string[] = [];
  for (const part of cmd.split(/&&|\|\||;|\||\n/)) {
    const words = part.trim().split(/\s+/).filter((w) => !/^\w+=/.test(w)); // FOO=bar cmd → cmd
    const first = (words[0] ?? "").replace(/^["'(]+|["')]+$/g, "");
    if (first && /^[\w./~@+-]+$/.test(first) && !names.includes(first)) names.push(first);
  }
  return { rules: names.map((n) => `${tool}(${n}:*)`), names };
}

/** Under a refused command: 允许一次 / 本项目总是允许 / 拒绝 (the conversation then continues by itself). */
function DenyCard({ toolId, tool, cmd, meta, project, running, resolved }: { toolId: string; tool: string; cmd: string; meta: RunMeta; project: Project | null; running: boolean; resolved: boolean }) {
  const { rules, names } = commandRules(tool, cmd);
  const [state, setState] = useState<"" | "once" | "project" | "no" | "busy">("");
  const [err, setErr] = useState("");
  const always = !!project && rules.length > 0 && rules.every((r) => project.allowRules?.includes(r));
  if (!rules.length || meta.options?.permission === "full") return null;
  const go = async (scope: "once" | "project" | "no") => {
    setState("busy");
    setErr("");
    try {
      if (scope === "no") {
        await mao.handleAction?.(meta.id, "approval:" + toolId, "resolve");
        setState(scope);
        return;
      }
      if (scope === "project" && project) await mao.setProjectRules(project.id, rules, true);
      else await mao.setRunOptions(meta.id, { ...DEFAULT_OPTS, ...meta.options, allowOnce: rules });
      const what = scope === "project" ? "以后在这个项目里都允许" : "只允许这一次";
      // a running claude keeps the permissions it started with: restart it (redirect) so the rule applies
      await mao.steerRun(meta.id, `[权限] 已允许运行这条命令（${what}）：\n${cmd}\n请重新运行它，然后继续之前的工作。`, undefined, "redirect");
      await mao.handleAction?.(meta.id, "approval:" + toolId, "resolve").catch(() => {});
      setState(scope);
    } catch (e) {
      setErr(cleanError(e));
      setState("");
    }
  };
  if (state === "no") return <div className="denycard done small muted">已拒绝。</div>;
  if (state === "once" || state === "project" || always)
    return <div className="denycard done small ok-text">已允许{state === "once" ? "这一次" : "（本项目总是允许 " + names.join("、") + "）"}</div>;
  if (resolved) return <div className="denycard done small muted">已处理。</div>;
  return (
    <div className="denycard" id={"approval-" + toolId} tabIndex={-1}>
      <span className="small">这条命令需要你允许：</span>
      <button className="btn small primary" disabled={state === "busy"} onClick={() => go("once")} title={running ? "会打断组长当前这一步，带着这个权限重新开始" : undefined}>
        允许一次
      </button>
      {project && (
        <button className="btn small" disabled={state === "busy"} onClick={() => go("project")} title={rules.join("  ")}>
          本项目总是允许 {names.join("、")}
        </button>
      )}
      <button className="btn small" disabled={state === "busy"} onClick={() => go("no")}>
        拒绝
      </button>
      {err && <span className="small bad-text">{err}</span>}
    </div>
  );
}

/** Explain a failed tool call in plain words (the full text stays in the tooltip). */
function denyReason(preview: string): string {
  if (/has been denied because Claude Code is running in don't ask mode/i.test(preview)) return "不在白名单内，没有运行";
  if (/denied/i.test(preview)) return "被拒绝：" + preview.slice(0, 80);
  return "出错：" + preview.slice(0, 100);
}

class ErrorBoundary extends Component<{ children: ReactNode }, { err: Error | null }> {
  state = { err: null as Error | null };
  static getDerivedStateFromError(err: Error) {
    return { err };
  }
  render() {
    if (!this.state.err) return this.props.children;
    return (
      <div className="crash">
        <h3>界面出错了</h3>
        <pre>{String(this.state.err.stack ?? this.state.err)}</pre>
        <button className="btn" onClick={() => this.setState({ err: null })}>
          重试
        </button>
      </div>
    );
  }
}

/** macOS shows ⌘ where Windows shows Ctrl (the key handlers accept both). */
const MOD = IS_MAC ? "⌘" : "Ctrl";
const SEND_KEYS = "Enter 发送，Shift + Enter 换行";

// ------------------------------------------------------------------ modals
function Modal(props: { title: string; children: ReactNode; onClose: () => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && props.onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);
  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div className="modal" role="dialog" aria-label={props.title}>
        <h3>{props.title}</h3>
        {props.children}
      </div>
    </div>
  );
}

function NewProjectModal({ onClose, onCreated, onImport }: { onClose: () => void; onCreated: (p: Project) => void; onImport: () => void }) {
  const [name, setName] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [loadError, setLoadError] = useState("");
  const [existing, setExisting] = useState<string>();
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  useEffect(() => {
    mao.defaultWorkdir().then(setWorkspace).catch((e) => setLoadError(cleanError(e)));
  }, []);

  const trimmed = name.trim();
  const invalid = !existing && trimmed ? projectFolderError(name) : undefined;
  const error = err || (!existing && loadError) || invalid;
  const separator = workspace.startsWith("/") ? "/" : "\\";
  const parent = workspace.endsWith(separator) ? workspace : workspace + separator;
  const preview = existing || (workspace && trimmed && !invalid ? parent + trimmed : workspace);
  const canCreate = !!trimmed && !!preview && !invalid && !busy;

  const run = async (work: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setErr("");
    try {
      await work();
    } catch (e) {
      setErr(cleanError(e));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const pickExisting = () => run(async () => {
    const d = await mao.pickDir(existing);
    if (!d) return;
    setExisting(d);
    if (!trimmed) setName(d.split(/[\\/]/).filter(Boolean).pop() ?? "");
  });
  const create = () => {
    if (canCreate) void run(async () => onCreated(await mao.createProject(trimmed, existing)));
  };

  return (
    <Modal title="新项目" onClose={() => { if (!pending.current) onClose(); }}>
      <label className="field">
        <span>项目名称</span>
        <input autoFocus value={name} disabled={busy} placeholder="例如：我的博客"
          onChange={(e) => { setName(e.target.value); setErr(""); }}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) create(); }} />
      </label>
      <div className="field">
        <span>{existing ? "使用已有文件夹" : "在默认工作区创建同名文件夹"}</span>
        <div className="folderbox" title={preview}>
          {preview || <i>{loadError ? "默认工作区不可用" : "正在读取工作区…"}</i>}
        </div>
        <div className="row">
          <button className="btn" disabled={busy} onClick={pickExisting}>
            选择已有文件夹…
          </button>
          {existing && <button className="btn" disabled={busy} onClick={() => { setExisting(undefined); setErr(""); }}>
            切回默认工作区
          </button>}
        </div>
      </div>
      {error && <div className="modal-err" role="alert">{error}</div>}
      <div className="modal-actions">
        <button className="btn ghost transfer-start" disabled={busy} onClick={onImport}>
          <WorkspaceIcon name="update" />导入交接包
        </button>
        <button className="btn" disabled={busy} onClick={onClose}>
          取消
        </button>
        <button className="btn primary" disabled={!canCreate} onClick={create}>
          创建项目
        </button>
      </div>
    </Modal>
  );
}

function RenameModal({ project, onClose }: { project: Project; onClose: () => void }) {
  const [name, setName] = useState(project.name);
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    try {
      await mao.renameProject(project.id, name);
      onClose();
    } catch (e) {
      setErr(cleanError(e));
    }
  };
  return (
    <Modal title="重命名项目" onClose={onClose}>
      <label className="field">
        <span>项目名称</span>
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && save()} />
      </label>
      {err && <div className="modal-err">{err}</div>}
      <div className="modal-actions">
        <button className="btn" onClick={onClose}>
          取消
        </button>
        <button className="btn primary" disabled={!name.trim()} onClick={save}>
          保存
        </button>
      </div>
    </Modal>
  );
}

function ConfirmModal(props: { title: string; children: ReactNode; confirm: string; danger?: boolean; onConfirm: () => void; onClose: () => void }) {
  return (
    <Modal title={props.title} onClose={props.onClose}>
      <div className="modal-text">{props.children}</div>
      <div className="modal-actions">
        <button className="btn" onClick={props.onClose}>
          取消
        </button>
        <button
          className={"btn " + (props.danger ? "danger" : "primary")}
          autoFocus
          onClick={() => {
            props.onConfirm();
            props.onClose();
          }}
        >
          {props.confirm}
        </button>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------ sidebar
function AuthBanner({ auth }: { auth: AuthInfo | null }) {
  if (!auth) return null;
  const rows = Object.keys(auth).filter((a) => a !== "deepseek" && auth[a] && auth[a].state !== "ok" && auth[a].state !== "missing" && auth[a].state !== "signed_out");
  if (!rows.length) return null;
  return (
    <>
      {rows.map((a) => {
        const s = auth[a];
        const name = who(a).name;
        const waiting = s.state === "logging_in" || s.state === "needed" || s.state === "simulated";
        return (
          <div key={a} className={"authbar " + (waiting ? "wait" : "bad")}>
            <Avatar who={a} size={22} />
            <span className="ab-text">
              {waiting
                ? s.state === "simulated"
                  ? `${name} 需要登录（模拟测试，未打开浏览器）。排队的 ${name} 任务会在登录后自动继续。`
                  : `${name} 需要登录，已为你打开浏览器。登录完成后，排队的 ${name} 任务会自动继续。`
                : `${name} ${s.state === "timeout" ? "等待登录超时" : "登录已取消"}。排队的任务没有执行，组长会决定改派给其他成员还是稍后重试。`}
            </span>
            {waiting ? (
              <>
                <button className="btn small" onClick={() => mao.authAction(a, "reopen")}>
                  重新打开登录页
                </button>
                <button className="linkbtn" onClick={() => mao.authAction(a, "cancel")}>
                  取消
                </button>
              </>
            ) : (
              <button className="btn small" onClick={() => mao.authAction(a, "retry")}>
                重新登录
              </button>
            )}
          </div>
        );
      })}
    </>
  );
}



type Selection = { kind: "run"; id: string } | { kind: "new"; projectId: string } | null;

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 20_000);
    return () => window.clearInterval(timer);
  }, []);
  return <>{now - since < 60_000 ? "刚开始" : "运行 " + duration(now - since)}</>;
}

/** What a conversation in the sidebar needs from the user. */
const NEEDS: Partial<Record<ActionKind, string>> = { interrupted: "任务中断", question: "等你答复", approval: "等你审批" };

/** A running conversation in the sidebar: who is at work, on what, and for how long. */
function LiveLines({ run, usage, waiting }: { run: RunMeta; usage: string; waiting?: ReactNode }) {
  const now = useSyncExternalStore(progress.subscribe, () => progress.get(run.id));
  const team = now?.members.length ? now.members : [run.turnLead ?? run.managedLead ?? "claude"];
  return (
    <>
      {waiting || (
        <span className="hist-now">
          <span className="hist-who">{team.slice(0, 3).map((id) => <Avatar key={id} who={id} size={18} />)}</span>
          <span title={team.map((id) => who(id).name).join("、") + (now ? "：" + now.text : "")}>{now?.text ?? STATUS_TEXT.running}</span>
        </span>
      )}
      <span className="hist-meta">
        <span><Elapsed since={now?.since ?? run.lastAt ?? run.startedAt} />{usage && " · " + usage}</span>
      </span>
    </>
  );
}

function Sidebar(props: {
  items: ActionItem[];
  unseen: string[];
  onActions: (runId?: string) => void;
  controlOpen: boolean;
  onControl: () => void;
  incoming?: string;
  onFolders: (projectId?: string) => void;
  projects: Project[];
  runs: RunMeta[];
  boards: Record<string, Board>;
  currentUsage: string;
  activity: Activity;
  quota: Quota;
  auth: AuthInfo | null;
  sel: Selection;
  onSelectRun: (id: string) => void;
  onNewConversation: (projectId: string) => void;
  onNewProject: () => void;
  onTransfer: (project?: Project) => void;
  onSettings: () => void;
  account: AccountStatus;
  onAccount: () => void;
  onRename: (p: Project) => void;
  onRemove: (p: Project) => void;
  env: EnvStatus | null;
}) {
  const { env } = props;
  const selRunId = props.sel?.kind === "run" ? props.sel.id : null;
  const selNewPid = props.sel?.kind === "new" ? props.sel.projectId : null;
  const [renaming, setRenaming] = useState<string | null>(null);
  /** projects whose 已归档 list is open */
  const [showArch, setShowArch] = useState<Record<string, boolean>>({});
  /** projects in progress that also show their quiet conversations */
  const [showQuiet, setShowQuiet] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState<{ x: number; y: number; run: RunMeta } | null>(null);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const key = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", key);
    };
  }, [menu]);
  const archive = (r: RunMeta, on: boolean) => {
    setMenu(null);
    mao.archiveRun(r.id, on).catch((e) => alert(cleanError(e)));
  };
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem("collapsed") ?? "{}");
    } catch {
      return {};
    }
  });
  const toggle = (id: string, close: boolean) => {
    const next = { ...collapsed, [id]: close };
    setCollapsed(next);
    try {
      localStorage.setItem("collapsed", JSON.stringify(next));
    } catch {
      /* ignore */
    }
  };
  const pending = useMemo(() => new Set(props.items.map((i) => i.runId)), [props.items]);
  const needs = useMemo(() => {
    const kinds = Object.keys(NEEDS);
    return new Map(props.items.filter((i) => NEEDS[i.kind]).sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind)).map((i) => [i.runId, i]));
  }, [props.items]);
  const conv = (p: Project, r: RunMeta) => {
      const bc = props.boards[p.id]?.conversations[r.id];
      const item = needs.get(r.id);
      // A lead at work picks up interrupted tasks by itself, and an interrupted conversation says so below.
      const need = item && (item.kind !== "interrupted" || r.status === "done" || r.status === "stopped") ? item : undefined;
      const fresh = props.unseen.includes(r.id);
      const result = r.status === "done" ? fresh && "已完成" :
        r.quotaPause?.state === "scheduled" ? "等待额度恢复" :
        r.quotaPause?.state === "saving" ? "保存续做进度" : STATUS_TEXT[r.status];
      const usage = r.id === selRunId ? props.currentUsage : savedUsageLabel(r);
      const waiting = r.status === "running" && bc?.status === "waiting";
      const asking = need && <span className="hist-now ask"><span title={need.title}>{need.kind === "interrupted" ? "任务中断，等你继续" : NEEDS[need.kind] + "：" + need.title}</span></span>;
      const waitTitle = waiting && bc?.waitingFor ? (props.boards[p.id]?.conversations[bc.waitingFor.conversationId]?.title ?? "其他对话") : "";
      return (
        <button key={r.id} className={"hist " + (r.id === selRunId ? "active" : "") + (r.status === "interrupted" ? " interrupted" : "") + (r.archivedAt ? " archived" : "")}
          onClick={() => props.onSelectRun(r.id)}
          onContextMenu={(e) => {
            e.preventDefault();
            setMenu({ x: Math.min(e.clientX, window.innerWidth - 150), y: Math.min(e.clientY, window.innerHeight - 125), run: r });
          }}
          title={r.title}
        >
          <span className={"sdot " + (need ? "ask" : waiting ? "waiting" : fresh && r.status === "done" ? "fresh" : r.status)} />
          <span
            className="hist-edit"
            role="button"
            title="重命名这个对话（也可以双击标题）"
            onClick={(e) => {
              e.stopPropagation();
              setRenaming(r.id);
            }}
          >
            <WorkspaceIcon name="edit" size={13} />
          </span>
          {r.status !== "running" && (
            <span
              className="hist-edit hist-arch"
              role="button"
              aria-label={r.archivedAt ? "取消归档" : "归档"}
              title={r.archivedAt ? "取消归档，放回对话列表" : "归档：从列表收起，记录都保留"}
              onClick={(e) => {
                e.stopPropagation();
                archive(r, !r.archivedAt);
              }}
            >
              <WorkspaceIcon name={r.archivedAt ? "unarchive" : "archive"} size={13} />
            </span>
          )}
          <span className="hist-main">
            {renaming === r.id ? (
              <input
                className="hist-rename"
                autoFocus
                defaultValue={r.title}
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  // Enter saves, Esc cancels (saving does not depend on the field losing focus)
                  if (e.key === "Enter") {
                    e.preventDefault();
                    const t = (e.target as HTMLInputElement).value.trim();
                    setRenaming(null);
                    if (t && t !== r.title) mao.renameRun(r.id, t).catch(() => {});
                  }
                  if (e.key === "Escape") setRenaming(null);
                }}
                onKeyUp={(e) => e.preventDefault()}
                onBlur={(e) => {
                  const t = e.target.value.trim();
                  setRenaming((cur) => (cur === r.id ? null : cur));
                  if (t && t !== r.title) mao.renameRun(r.id, t).catch(() => {});
                }}
              />
            ) : (
              <span className="hist-title" onDoubleClick={(e) => (e.stopPropagation(), setRenaming(r.id))}>
                {r.title}
              </span>
            )}
            {r.status === "running" ? (
              <LiveLines run={r} usage={usage} waiting={asking ?? (waiting && <span className="hist-now waittext"><span>等待「{waitTitle}」</span></span>)} />
            ) : (
              <>
                {asking}
                <span className="hist-meta">
                  <span>
                    {result && <>{fresh || pending.has(r.id) ? <b className={r.status === "waiting" ? "hist-paused" : undefined}>{result}</b> : result} · </>}
                    {[timeLabel(r.lastAt ?? r.startedAt), usage].filter(Boolean).join(" · ")}
                  </span>
                  {r.status === "interrupted" && (
                    <span
                      className="hist-resume"
                      role="button"
                      title="继续上次的任务：从中断的地方接着做"
                      onClick={(e) => {
                        e.stopPropagation();
                        props.onActions(r.id);
                      }}
                    >
                      继续
                    </span>
                  )}
                </span>
              </>
            )}
          </span>
        </button>
      );
  };
  /** open: undefined when there is nothing to unfold. count: what the row says about folded conversations. */
  const row = (p: Project, open: boolean | undefined, onClick: () => void, count?: ReactNode, current = false) => (
    <div className={"proj-row" + (selNewPid === p.id || current ? " active" : "")}>
      <button className="proj-main" onClick={onClick} aria-expanded={open} title={p.folder}>
        {open !== undefined && (
          <span className={"caret" + (open ? " open" : "")}>
            <WorkspaceIcon name="right" size={14} />
          </span>
        )}
        <WorkspaceIcon name="folder" size={16} />
        <span className="proj-name">{p.name}</span>
        {count}
      </button>
      <span className="proj-actions">
        <button title="打开项目文件夹" onClick={() => mao.openPath(p.folder)}>
          <WorkspaceIcon name="folder" size={14} />
        </button>
        {props.account.mode === "account" && <button title="在我的设备上显示或转移项目" aria-label="管理跨设备项目" onClick={() => props.onFolders(p.id)}>
          <WorkspaceIcon name="devices" size={14} />
        </button>}
        <button title="导出交接包" aria-label="导出交接包" onClick={() => props.onTransfer(p)}>
          <WorkspaceIcon name="upload" size={14} />
        </button>
        <button title="重命名" onClick={() => props.onRename(p)}>
          <WorkspaceIcon name="edit" size={14} />
        </button>
        <button title="从列表移除（不删除文件）" onClick={() => props.onRemove(p)}>
          <WorkspaceIcon name="close" size={14} />
        </button>
      </span>
      <button className="proj-new" title="新对话" aria-label="新对话" onClick={() => props.onNewConversation(p.id)}>
        <WorkspaceIcon name="compose" size={15} />
      </button>
    </div>
  );
  const archivedList = (p: Project, archived: RunMeta[]) => {
    const key = p.id + ":archive";
    const open = term ? !foldedResults[key] : !!showArch[p.id];
    return (
      archived.length > 0 && (
        <>
          <button className="arch-head" onClick={() => (term ? toggleResult(key) : setShowArch((x) => ({ ...x, [p.id]: !x[p.id] })))} aria-expanded={open}>
            <WorkspaceIcon name="archive" size={14} />已归档 {archived.length}
            <span className={"caret" + (open ? " open" : "")}><WorkspaceIcon name="right" size={12} /></span>
          </button>
          {open && archived.map((r) => conv(p, r))}
        </>
      )
    );
  };
  const [query, setSearch] = useState("");
  const [foldedResults, setFoldedResults] = useState<Record<string, boolean>>({});
  const setQuery = (text: string) => {
    setSearch(text);
    setFoldedResults({});
  };
  const toggleResult = (key: string) => setFoldedResults((old) => ({ ...old, [key]: !old[key] }));
  const term = query.trim().toLocaleLowerCase();
  // Keep search local to titles already loaded in the sidebar. Build the
  // project index once per metadata change instead of scanning all runs per row.
  const byProject = useMemo(() => {
    const groups = new Map<string, RunMeta[]>();
    for (const run of props.runs) {
      if (!run.projectId) continue;
      const list = groups.get(run.projectId);
      if (list) list.push(run);
      else groups.set(run.projectId, [run]);
    }
    return groups;
  }, [props.runs]);
  const isLive = (r: RunMeta) => inProgress(r, pending, props.unseen);
  // Opening a result ends that. Its project stays in place until the user goes on to another conversation.
  const kept = useRef<string | null>(null);
  if (kept.current !== selRunId) kept.current = null;
  if (props.runs.some((r) => r.id === selRunId && isLive(r))) kept.current = selRunId;
  const keptId = kept.current;
  const matches = useMemo(
    () =>
      props.projects.flatMap((project) => {
        const all = byProject.get(project.id) ?? [];
        const whole = !term || project.name.toLocaleLowerCase().includes(term);
        const runs = whole ? all : all.filter((r) => (r.title ?? "").toLocaleLowerCase().includes(term));
        if (!whole && !runs.length) return [];
        const convs = runs.filter((r) => !r.archivedAt);
        const archived = runs.filter((r) => r.archivedAt).sort((a, b) => b.archivedAt! - a.archivedAt!);
        const live = convs.filter((r) => isLive(r) || r.id === keptId).sort((a, b) => a.startedAt - b.startedAt);
        return [{ project, runs, convs, archived, live, nRunning: convs.filter((r) => r.status === "running").length }];
      }),
    [byProject, props.projects, term, pending, props.unseen, keptId],
  );
  const { live: ahead, rest } = useMemo(() => splitProjects(matches), [matches]);
  const grouped = !term && ahead.length > 0;
  // A small workspace shows all its conversations. In a large one only those projects are open that the user goes to, at the
  // start the one used last. This is decided once, so that nothing folds by itself while the app is open.
  const large = useRef<boolean | undefined>(undefined);
  if (props.projects.length && props.runs.length) large.current ??= props.projects.length + props.runs.filter((r) => !r.archivedAt).length > 14;
  const opened = useRef(new Set<string>());
  const home = props.runs.find((r) => r.id === selRunId)?.projectId ?? (opened.current.size || grouped || term ? undefined : rest[0]?.project.id);
  if (home) opened.current.add(home);
  // The conversation on screen stays in view, also when its project moves up because it starts to run.
  const list = useRef<HTMLElement>(null);
  const selLive = ahead.some((p) => p.live.some((r) => r.id === selRunId));
  useEffect(() => {
    // The braces matter: in current Chromium scrollIntoView returns a promise.
    list.current?.querySelector(".hist.active")?.scrollIntoView({ block: "nearest" });
  }, [selRunId, selLive]);
  const team = ["claude", ...AGENT_ORDER].map((id) => ({ id, ...presence(id, env, props.activity, props.quota, props.auth ?? undefined) }));
  const busy = team.filter((agent) => agent.state === "busy").length;
  const online = team.filter((agent) => agent.state !== "off").length;
  const columns = team.length <= 6 ? team.length : Math.min(6, Math.ceil(team.length / 2));
  return (
    <aside ref={list} className="sidebar" aria-label="项目与对话">
      <div className="brand">{!IS_MAC && <Brand />}</div>
      <div className="project-search">
        <WorkspaceIcon name="search" size={15} />
        <input
          id="project-search"
          type="search"
          aria-label="搜索项目或对话"
          placeholder="搜索项目或对话"
          value={query}
          autoComplete="off"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (query) setQuery("");
              else e.currentTarget.blur();
            }
          }}
        />
        {query ? (
          <button
            aria-label="清除搜索"
            onClick={() => {
              setQuery("");
              document.getElementById("project-search")?.focus();
            }}
          >
            <WorkspaceIcon name="close" size={14} />
          </button>
        ) : (
          <kbd>{MOD} K</kbd>
        )}
      </div>
      <nav className="side-pages" aria-label="总览">
        <button className="action-entry" data-page="control" aria-pressed={props.controlOpen} onClick={props.onControl}
          title="查看项目进度、统筹、待办与执行记录">
          <WorkspaceIcon name="control" size={16} />控制中心
        </button>
        {props.items.length > 0 && (
          <button className="action-badge" aria-label={`待我处理，${props.items.length} 项`} aria-live="polite"
            title="打开待我处理" onClick={() => props.onActions()}>{props.items.length}</button>
        )}
      </nav>
      {props.incoming && <button className="handoff-inbox" onClick={() => props.onFolders()} title={props.incoming}>
        <WorkspaceIcon name="inbox" size={16} />待接收项目<span>{props.incoming}</span></button>}
      <div className="projects-head">
        <span>{term ? "搜索结果" : grouped ? "正在推进 " + ahead.length : "项目"}</span>
        <button className="btn small icon ghost transfer-start-icon" title="导入交接包" aria-label="导入交接包"
          onClick={() => { setQuery(""); props.onTransfer(); }}>
          <WorkspaceIcon name="update" size={15} />
        </button>
        <button
          className="new-project"
          onClick={() => {
            setQuery("");
            props.onNewProject();
          }}
        >
          <WorkspaceIcon name="plus" size={14} />新项目
        </button>
      </div>
      {grouped && (
        <div className="history ahead" role="group" aria-label="正在推进">
          {ahead.map(({ project: p, convs, archived, live }) => {
            const quiet = convs.filter((r) => !live.includes(r));
            const more = quiet.length + archived.length;
            const open = more > 0 && (showQuiet[p.id] ?? !large.current);
            // The conversation on screen is never hidden behind the fold.
            const shown = open ? live : convs.filter((r) => live.includes(r) || r.id === selRunId).sort((a, b) => a.startedAt - b.startedAt);
            return (
              <div key={p.id} className="proj open">
                {more > 0
                  ? row(p, open, () => setShowQuiet((x) => ({ ...x, [p.id]: !open })), !open && <span className="proj-more" title={`另有 ${more} 个对话`}>+{more}</span>)
                  : row(p, undefined, () => props.onSelectRun(live[0].id))}
                <div className="convs">
                  {shown.map((r) => conv(p, r))}
                  {open && quiet.map((r) => conv(p, r))}
                  {open && archivedList(p, archived)}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {grouped && rest.length > 0 && <div className="projects-head">其他项目</div>}
      {(!grouped || rest.length > 0) && (
        <div className="history">
          {matches.length === 0 && (
            <div role="status" className="empty-small">
              {term ? "未找到匹配的项目或对话" : "还没有项目"}
            </div>
          )}
          {(term ? [...ahead, ...rest] : rest).map(({ project: p, convs, archived, nRunning }) => {
            const isCollapsed = term ? !!foldedResults[p.id] : (collapsed[p.id] ?? (!!large.current && !opened.current.has(p.id)));
            return (
              <div key={p.id} className={"proj" + (isCollapsed ? "" : " open")}>
                {row(p, !isCollapsed, () => (term ? toggleResult(p.id) : toggle(p.id, !isCollapsed)),
                  isCollapsed && nRunning > 0 && <span className="proj-running" title={`${nRunning} 个对话运行中`}>{nRunning}</span>,
                  isCollapsed && convs.some((r) => r.id === selRunId))}
                {!isCollapsed && (
                  <div className="convs">
                    {convs.map((r) => conv(p, r))}
                    {convs.length === 0 && <div className="empty-small">{archived.length ? "对话都已归档" : "还没有对话"}</div>}
                    {archivedList(p, archived)}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {menu &&
        createPortal(
          <div className="ctxmenu" style={{ left: menu.x, top: menu.y }} onMouseDown={(e) => e.stopPropagation()}>
            <button
              onClick={() => {
                setRenaming(menu.run.id);
                setMenu(null);
              }}
            >
              重命名
            </button>
            <button
              title="按第一条消息的内容重新起一个标题"
              onClick={() => {
                const id = menu.run.id;
                setMenu(null);
                mao.retitleRun(id).catch((e) => alert(cleanError(e)));
              }}
            >
              重新生成标题
            </button>
            <button
              disabled={menu.run.status === "running"}
              title={menu.run.status === "running" ? "任务还在运行" : ""}
              onClick={() => archive(menu.run, !menu.run.archivedAt)}
            >
              {menu.run.archivedAt ? "取消归档" : "归档"}
            </button>
          </div>,
          document.body,
        )}
      <div className="sidebar-team" role="group" aria-labelledby="team-summary">
        <span id="team-summary" className="team-label">智能体，{busy ? busy + " 位工作中" : online + " 位在线"}</span>
        <div className="presence" style={{ "--columns": columns } as React.CSSProperties}>
          {team.map(({ id, state, tip }) => (
            <PresenceAvatar key={id} who={id} size={40} presence={{ state, tip }} />
          ))}
        </div>
      </div>
      <div className="side-foot">
        <button className="side-account" onClick={props.onAccount} title={props.account.user?.email ?? "登录工作室，开启跨设备同步"}>
          {props.account.user ? <AccountAvatar user={props.account.user} size={24} /> : <WorkspaceIcon name="account" size={18} />}
          <span>{props.account.user?.name || props.account.user?.email || "登录 / 注册"}</span>
          {props.account.mode === "account" && <i className={"account-indicator " + props.account.sync} />}
        </button>
        <button className="side-settings" title="设置（智能体、默认模型、数据目录…）" aria-label="设置" onClick={props.onSettings}>
          <WorkspaceIcon name="settings" size={18} />
        </button>
      </div>
    </aside>
  );

}

// ------------------------------------------------------------------ env banner
function EnvBanner({ env, group, onRefresh, onOpenPaths }: {
  env: EnvStatus | null; group?: WorkGroup; onRefresh: () => void; onOpenPaths: (target: true | "claude" | "codex" | "deepseek") => void;
}) {
  const [building, setBuilding] = useState(false);
  const [out, setOut] = useState<string | null>(null);
  const [copied, setCopied] = useState<"" | "busy" | "ok" | "fail">("");
  if (!env) return null;
  const fix = "点下面的「一键安装 / 登录…」：应用会自动安装到自己的文件夹，不用打开终端";
  const problems: ReactNode[] = [];
  const needs = (id: string) => group?.lead === id || group?.members.some(m => m.id === id);
  const claude = needs("claude") && !env.claude;
  const codex = needs("codex") && !env.codex;
  if (claude)
    problems.push(
      <li key="c">
        <b>Claude Code 未安装</b>（找不到 {IS_MAC ? "claude" : "claude.exe"}）。{fix}。
      </li>,
    );
  if (!env.bridgeBuilt)
    problems.push(
      <li key="b">
        bridge 还没编译。
        <button
          className="btn small"
          disabled={building}
          onClick={async () => {
            setBuilding(true);
            const r = await mao.buildBridge();
            setBuilding(false);
            setOut(r.ok ? null : r.output);
            onRefresh();
          }}
        >
          {building ? "编译中…" : "编译 bridge"}
        </button>
      </li>,
    );
  if (codex)
    problems.push(
      <li key="x">
        <b>ChatGPT（Codex 命令行）未安装</b>（委派给 ChatGPT 会失败）。{fix}。
      </li>,
    );
  if (needs("deepseek") && !env.dsh)
    problems.push(
      <li key="d">
        <b>DeepSeek Harness 未安装</b>（委派给 DeepSeek 会失败，不用 DeepSeek 可以忽略）。从官网下载安装后点「重新检测」，或在设置里指定程序路径。
      </li>,
    );
  else if (needs("deepseek") && !env.deepseekKey) problems.push(<li key="k">还没有 DeepSeek API Key（委派给 DeepSeek 会失败）。在「设置 → 智能体 → DeepSeek」里填入即可。</li>);
  if (!problems.length) return null;
  const copy = async () => {
    setCopied("busy");
    try {
      await mao.copyDiagnostics();
      setCopied("ok");
    } catch {
      setCopied("fail");
    }
  };
  return (
    <div className="banner">
      <b>环境检查</b>
      <ul>{problems}</ul>
      {out && <pre>{out}</pre>}
      <div className="banner-actions">
        <button className="linkbtn" onClick={onRefresh}>
          重新检测
        </button>
        <button className="linkbtn" onClick={() => onOpenPaths(claude ? "claude" : codex ? "codex" :
          needs("deepseek") && (!env.dsh || !env.deepseekKey) ? "deepseek" : true)}>
          一键安装 / 登录…
        </button>
        <button className="linkbtn" disabled={copied === "busy"} onClick={copy} title="复制查找过程（PATH、查找过的位置、版本号）到剪贴板，不含任何 Key">
          {copied === "busy" ? "正在收集…" : copied === "ok" ? "已复制诊断信息" : copied === "fail" ? "复制失败" : "复制诊断信息"}
        </button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ chat
function buildChat(events: RunEvent[]): ChatItem[] {
  const out: ChatItem[] = [];
  const toolIdx = new Map<string, ChatTool>();
  const delIdx = new Map<string, ChatItem & { type: "delegate" }>();
  const steerIdx = new Map<string, { acked: boolean }>();
  const stderrTail: string[] = [];
  let turnStart = 0;
  let lastResult: Extract<ChatItem, { type: "result" }> | undefined;
  const settleTools = (t: number) => {
    for (const item of toolIdx.values()) {
      if (item.pending) {
        item.pending = false;
        item.endedAt = t;
      }
    }
  };
  for (const ev of events) {
    const last = out[out.length - 1];
    switch (ev.k) {
      case "user": {
        if (!ev.steer || ev.steer === "redirect") {
          settleTools(ev.t);
          turnStart = out.length;
          lastResult = undefined;
        }
        const u = { type: "user" as const, ev, acked: false };
        if (ev.sid) steerIdx.set(ev.sid, u);
        out.push(u);
        break;
      }
      case "steer_ack": {
        const u = steerIdx.get(ev.sid);
        if (u) u.acked = true;
        break;
      }
      case "task_started": {
        const d=delIdx.get(ev.id);
        if (d) d.ev = { ...d.ev, who: ev.who ?? d.ev.who, selection: ev.selection ?? d.ev.selection, queued: false, t: ev.t };
        break;
      }
      case "delegate_detached": {
        const d = delIdx.get(ev.id);
        if (d) d.detached = true;
        break;
      }
      case "text":
        out.push({ type: "text", ev });
        break;
      case "tool": {
        const item = { ev, pending: ev.started === true };
        toolIdx.set(ev.id, item);
        if (last?.type === "tools") last.items.push(item);
        else out.push({ type: "tools", items: [item] });
        break;
      }
      case "tool_result": {
        const it = toolIdx.get(ev.id);
        if (it) {
          it.result = ev;
          it.pending = false;
          if (ev.tool) it.ev = { ...it.ev, ...ev.tool };
        }
        break;
      }
      case "delegate": {
        const d = { type: "delegate" as const, ev, acts: 0 };
        delIdx.set(ev.id, d);
        out.push(d);
        break;
      }
      case "worker": {
        const d = delIdx.get(ev.id);
        if (d) {
          d.last = { kind: ev.kind, text: ev.text, t: ev.t };
          d.acts++;
        }
        break;
      }
      case "delegate_result": {
        const d = delIdx.get(ev.id);
        if (d) d.result = ev;
        break;
      }
      case "verdict":
        out.push({ type: "verdict", ev });
        break;
      case "note":
        out.push({ type: "note", ev });
        break;
      case "result":
        settleTools(ev.t);
        lastResult = { type: "result", ev, start: turnStart };
        out.push(lastResult);
        turnStart = out.length;
        break;
      case "notice":
        // it explains why the lead stopped: the raw "exited with code 1" box above it says nothing more
        if (last?.type === "exit") { out.pop(); turnStart = out.length; }
        out.push({ type: "notice", ev });
        break;
      case "stderr":
        stderrTail.push(ev.text);
        if (stderrTail.length > 12) stderrTail.shift();
        if (last?.type === "stderr") last.lines.push(ev.text);
        else out.push({ type: "stderr", seq: ev.seq, lines: [ev.text] });
        break;
      case "transfer":
      case "exit":
        settleTools(ev.t);
        // delegations still running when claude exited were killed with it
        for (const d of delIdx.values()) if (!d.result && !d.ended) {
          d.ended = ev.k === "transfer" ? "已停止" : ev.redirect ? "已打断" : ev.stopped ? "已停止" : "已中断";
          d.endedT = ev.t;
        }
        if (ev.k === "exit" && (ev.stopped || ev.code !== 0 || !lastResult)) {
          if (lastResult) lastResult.aborted = true;
          out.push({ type: "exit", ev, stderr: ev.stopped ? [] : [...stderrTail] });
        }
        delIdx.clear();
        toolIdx.clear();
        stderrTail.length = 0;
        lastResult = undefined;
        turnStart = out.length;
        break;
    }
  }
  return out;
}

function ToolLine({ item: { ev, result } }: { item: ChatTool }) {
  const name = shortToolName(ev.name);
  return (
    <div className={"toolline" + (result?.isError ? " err" : "")} title={result?.preview}>
      <span className={"tname" + (ev.name.startsWith("mcp__") ? " collab" : "")}>{TOOL_LABEL[name] ?? name}</span>
      <span className="tsum">{ev.summary}</span>
      {result?.isError && <span className="terr">{denyReason(result.preview)}</span>}
    </div>
  );
}

function toolProgress(items: ChatTool[], live: boolean): string {
  // Prioritize the newest unfinished call, while keeping the whole group's
  // purpose visible. Parallel results can arrive in a different order.
  const current = live ? items.slice().reverse().find(item => item.pending) : undefined;
  const ordered = current ? [current, ...items.filter(item => item !== current)] : items;
  const task = summarizeToolGroup(ordered.map(item => item.ev));
  return live ? (current ? "正在处理 · " : "最近操作 · ") + task : task;
}

function toolElapsed(items: ChatTool[]): string {
  const start = items[0].ev.t;
  let end = start;
  let estimated = false;
  for (const { ev, result, endedAt } of items) {
    end = Math.max(end, ev.t, result?.t ?? endedAt ?? ev.t);
    if (!ev.started || (!result && endedAt === undefined)) estimated = true;
  }
  // Older histories may only have completion records, so their recorded span
  // is an estimate. A lone timestamp cannot establish an elapsed time.
  if (estimated && end === start) return "用时未知";
  const seconds = Math.round((end - start) / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const duration = [hours && `${hours} 小时`, minutes && `${minutes} 分钟`, `${seconds % 60} 秒`].filter(Boolean).join(" ");
  return `${estimated ? "用时约" : "用时"} ${duration}`;
}

function ToolLog({ items, live }: { items: ChatTool[]; live: boolean }) {
  const [open, setOpen] = useState(false);
  const failed = items.filter(({ result }) => result?.isError).length;
  const progress = toolProgress(items, live);
  const count = `${items.length} 次工具调用`;
  return (
    <details className="tool-log" data-live={live || undefined} onToggle={e => setOpen(e.currentTarget.open)}>
      <summary title={live ? undefined : count}>
        {live && <WorkspaceIcon name="terminal" size={15} />}
        <span className={"tool-log-description" + (live ? " tool-live-status" : "")} title={progress} aria-live={live ? "polite" : undefined}>{progress}</span>
        {live ? <span className="tool-log-count">{count}</span> : <span className="tool-log-elapsed">{toolElapsed(items)}</span>}
        {failed > 0 && <span className="tool-fail-count">{failed} 次失败</span>}
        <WorkspaceIcon name="right" size={13} />
      </summary>
      {open && <div className="tool-log-rows">
        {items.map(item => <ToolLine key={item.ev.seq} item={item} />)}
      </div>}
    </details>
  );
}

type ToolSection =
  | { kind: "log"; items: ChatTool[] }
  | { kind: "mac"; item: ChatTool; stopped: boolean }
  | { kind: "approval"; item: ChatTool };

function toolSections(items: ChatTool[]): ToolSection[] {
  const sections: ToolSection[] = [];
  for (const item of items) {
    const { ev, result } = item;
    const shell = ev.name === "Bash" || ev.name === "PowerShell";
    const stopped = shell && !!result?.isError && result.preview.includes("[Mac 系统权限]");
    const last = sections.at(-1);
    // Keep permission actions in the timeline even when surrounding logs are folded.
    if (IS_MAC && (stopped || ev.name === "mcp__mao-bridge__check_mac_permissions")) sections.push({ kind: "mac", item, stopped });
    else if (shell && result?.isError && isDenied(result.preview)) sections.push({ kind: "approval", item });
    else if (last?.kind === "log") last.items.push(item);
    else sections.push({ kind: "log", items: [item] });
  }
  return sections;
}

/** A downloaded installer stays recheckable until the user installs or dismisses it. */
function UpdateBanner() {
  const s = useUpdateStatus();
  const [later, setLater] = useState<string>();
  const [ipcError, setIpcError] = useState("");
  if (!s?.version || later === s.version) return null;
  const ready = s.state === "ready";
  const managed = ready && s.protected;
  const manual = s.state === "available";
  const busy = s.state === "checking" || s.state === "downloading";
  if (!ready && !manual && !busy && s.state !== "error") return null;
  const check = () => {
    setIpcError("");
    mao.checkUpdate().catch((error) => setIpcError(cleanError(error)));
  };
  const text =
    s.state === "checking"
      ? "正在检查最新版本…"
      : s.state === "downloading"
        ? "正在下载 v" + s.version + (s.percent != null && s.percent >= 0 ? " · " + s.percent + "%" : "")
        : ready
          ? managed ? "已下载 v" + s.version + " · 授权后空闲安装" : (s.error ? "检查失败，仍可安装 v" : "已下载 v") + s.version
          : manual
            ? "v" + s.version + " 需手动安装"
            : "下载 v" + s.version + " 失败";
  return (
    <div className="banner update" title={ipcError || s.error || s.reason}>
      <span className="update-label" role="status">
        <WorkspaceIcon name="update" size={17} />
        <strong>{ipcError ? "检查失败，请稍后重试" : text}</strong>
        <span className="update-current">当前 v{s.current}</span>
      </span>
      {!busy && (
        <button className="btn small check-update" onClick={check}>
          检查更新
        </button>
      )}
      {((ready && !managed) || manual) && (
        <button className="btn small primary" onClick={() => mao.installUpdate(s.state, s.version)}>
          {ready ? "立即重启" : "前往下载"}
        </button>
      )}
      <button
        className="btn small later"
        title={managed ? "在控制中心的项目统筹中确认安装授权，全部任务结束后等待空闲安装" : "稍后从设置中检查更新"}
        onClick={() => setLater(s.version)}
      >
        稍后
      </button>
    </div>
  );
}

/** The chosen work group: the lead in the middle and a thread to every member, a stronger one to the deputy. */
function Weave({ group }: { group: WorkGroup }) {
  const { nodes, more, shift } = teamPicture(group);
  return (
    <div className="weave" aria-hidden="true" style={{ translate: shift + "px" }}>
      <svg viewBox="0 0 380 148">
        <linearGradient id="weave-bands" gradientUnits="userSpaceOnUse" x1="60" y1="0" x2="330" y2="148">
          <stop stopColor="var(--band-1)" />
          <stop offset=".5" stopColor="var(--band-2)" />
          <stop offset="1" stopColor="var(--band-3)" />
        </linearGradient>
        {["strand", "light"].map((kind) => nodes.map(({ id, post, threads }, i) => threads.map((d) => (
          <path key={kind + id + d} className={kind + " " + post} style={{ animationDelay: i * 0.55 + "s" }} d={d} />
        ))))}
      </svg>
      <span className="weave-node" style={{ left: LEAD.x, top: LEAD.y }}><Avatar who={group.lead} size={PORTRAIT.lead} /></span>
      {nodes.map(({ id, post, x, y }) => <span key={id} className="weave-node" style={{ left: x, top: y }}><Avatar who={id} size={PORTRAIT[post]} /></span>)}
      {more > 0 && <span className="weave-more" style={{ left: LEAD.x, top: 134 }}>+{more}</span>}
    </div>
  );
}

/** Select a workspace before starting a conversation. */
export interface WelcomeProps {
  projects: Project[];
  project: Project | null;
  group?: WorkGroup;
  onPick: (projectId: string) => void;
  onNewProject: () => void;
  onImport: () => void;
}

function Welcome({ projects, project, group, onPick, onNewProject, onImport }: WelcomeProps) {
  const others = group ? group.members.length - (group.deputy ? 1 : 0) : 0;
  const team = group && [
    who(group.lead).name + " 带队",
    group.deputy && who(group.deputy).name + " 任副组长",
    others > 0 && (group.deputy ? "另有 " : "") + others + " 位成员待命",
  ].filter(Boolean).join("，");
  return (
    <div className="chat empty">
      <div className="welcome-min">
        {project && group?.members.length ? <Weave group={group} /> : <img className="studio-mark" src={STUDIO_ICON} alt="" draggable={false} />}
        <h1>{project ? "开始新对话" : projects.length ? "选择一个项目" : `欢迎来到 ${APP_NAME}`}</h1>
        <p className="whint">
          {project
            ? group ? <>{team}。{group.deputy && <br />}在下方输入任务，或换个工作目录</> : "选择或创建工作组，指定这次任务的组长和成员"
            : projects.length
              ? "选择工作目录后，就可以和团队一起开始任务"
              : "为第一个项目选择一个文件夹，保存这次工作的文件"}
        </p>
        {projects.length ? (
          <div className="wcard">
            {projects.map((p) => (
              <button
                key={p.id}
                className={"wrow" + (project?.id === p.id ? " on" : "")}
                aria-pressed={project?.id === p.id}
                title={p.folder}
                onClick={() => onPick(p.id)}
              >
                <WorkspaceIcon name="folder" size={17} />
                <span className="wname">{p.name}</span>
                <span className="wfolder">{p.folder}</span>
                {project?.id === p.id && <span className="wcheck" />}
              </button>
            ))}
            <button className="wrow add" onClick={onNewProject}>
              <WorkspaceIcon name="plus" size={17} />新项目
            </button>
          </div>
        ) : (
          <div className="row wrap">
            <button className="btn primary wstart" onClick={onNewProject}>
              <WorkspaceIcon name="plus" size={17} />新项目
            </button>
            <button className="btn wstart" onClick={onImport}>
              <WorkspaceIcon name="update" size={17} />导入交接包
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ attachments
const fmtSize = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
function Thumb({ a, onOpen }: { a: Attachment; onOpen: (src: string) => void }) {
  const [src, setSrc] = useState<string | null>(null);
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let live = true;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      observer.disconnect();
      previewOf(mao, a.path).then((s) => live && setSrc(s));
    }, { rootMargin: "240px" });
    observer.observe(ref.current!);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [a.path]);
  return (
    <button
      ref={ref}
      type="button"
      className="att-preview"
      title={a.name + "（" + fmtSize(a.size) + "）— 点击放大"}
      aria-label={"查看原图 " + a.name}
      onClick={() => onOpen("studio-attachment://image/?path=" + encodeURIComponent(a.path))}
    >
      {src ? <img className="att-thumb" src={src} alt={a.name} /> : <span className="att-thumb ph"><WorkspaceIcon name="image" size={20} /></span>}
    </button>
  );
}

function Lightbox({ src, onClose }: { src: string; onClose: () => void }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);
  return (
    <div className="lightbox" onClick={onClose}>
      {failed ? <span role="alert">无法打开原图，点击关闭</span> : <img src={src} alt="附件原图" onError={() => setFailed(true)} />}
    </div>
  );
}

/** Show the originating conversation independently of delivery state. */
function MessageTag({ ev, acked, live }: { ev: Extract<RunEvent, { k: "user" }>; acked: boolean; live: boolean }) {
  const { steer: mode, projectFrom } = ev;
  const kind = mode === "redirect" ? "打断并改向" : "任务中引导";
  const state = acked ? "已送达" : !live ? "未送达" : mode === "live" ? "等组长做完当前这一步" : mode === "redirect" ? "正在停止当前这一轮" : "排队中，本轮结束后送达";
  return (
    <div className={"steer-tag" + (acked ? " ok" : "")}>
      {projectFrom ? (
        <span className="project-source" title={`${projectFrom.title} · ${projectFrom.id}`}>同项目指令 · 来自「{projectFrom.title}」</span>
      ) : <span className="steer-kind">{kind}</span>}
      {mode && <span className="steer-state">{state}</span>}
    </div>
  );
}

/** Attachments of a message; removable chips in the composer when onRemove is given. */
function Attachments({ list, onRemove }: { list: Attachment[]; onRemove?: (a: Attachment) => void }) {
  const [big, setBig] = useState<string | null>(null);
  return (
    <div className={"atts" + (onRemove ? " editing" : "")}>
      {list.map((a) => (
        <div key={a.path} className={"att" + (a.image ? " img" : "")}>
          {a.image ? (
            <Thumb a={a} onOpen={setBig} />
          ) : (
            <span className="att-file" title={a.path} onClick={() => !onRemove && mao.openPath(a.path.replace(/[\\/][^\\/]*$/, ""))}>
              <WorkspaceIcon name="file" size={15} /><span className="att-name">{a.name}</span><span className="att-size">{fmtSize(a.size)}</span>
            </span>
          )}
          {onRemove && (
            <button className="att-x" title="移除" aria-label={"移除 " + a.name} onClick={() => onRemove(a)}>
              <WorkspaceIcon name="close" size={11} />
            </button>
          )}
        </div>
      ))}
      {big && <Lightbox src={big} onClose={() => setBig(null)} />}
    </div>
  );
}

type EarlierPage = { cursor: number; state: "ready" | "loading" | "failed" };
/** For whoever inserts older records (`keep` the messages in view in their place) or scrolls to a message (`hold` off new records). */
type ChatPlace = { keep: () => void; hold: (ms: number) => void; follow: () => void };

function ChatView(props: { onRecovery: (id: string) => void; onMacPermissions: (trigger: HTMLButtonElement) => void; refreshTail: (stillFollowing: () => boolean) => void; earlier: EarlierPage | null; loadEarlier: () => void; place: React.Ref<ChatPlace>; assignments: ReturnType<typeof deriveTasks>["byId"]; events: RunEvent[]; running: boolean; meta: RunMeta | null; project: Project | null; welcome: Omit<WelcomeProps, "project">; authWait?: (id: string) => boolean; annots?: Annot[]; onAnnotate?: (a: { seq: number; quote: string; note: string }) => void }) {
  const flat = useMemo(() => buildChat(props.events), [props.events]);
  const pause = props.meta?.status !== "waiting" ? undefined
    : props.meta.quotaPause?.state === "scheduled" ? "等待额度恢复"
    : props.meta.quotaPause?.state === "saving" ? "正在保存进度" : "等待人工核对";
  // Only the current turn is paused. Keep previous failures visible in history.
  const pausedResult = pause ? [...flat].reverse().find(it => it.type === "result" || it.type === "user") : undefined;
  const pausedExit = pause ? [...flat].reverse().find(it => it.type === "exit" || it.type === "user") : undefined;
  // Keep a live timeline in place while someone is reading it. Returning
  // to the bottom lets any newly finished turns collapse.
  const [foldThrough, setFoldThrough] = useState(Infinity);
  const items = useMemo(() => groupReplies(flat, {
    paused: pausedResult, foldThrough, assignments: props.assignments,
    ordinaryTools: items => toolSections(items).every(s => s.kind === "log"),
  }), [flat, pausedResult, foldThrough, props.assignments]);
  const { resolved, transferred } = useMemo(() => {
    const resolved = new Set<string>();
    let transferred = -1;
    for (const e of props.events) {
      if (e.k === "transfer") { transferred = e.seq; resolved.clear(); }
      if (e.k === "action_resolved") resolved.add(e.key);
    }
    return { resolved, transferred };
  }, [props.events]);
  const hasPendingTools = useMemo(() => props.running && items.some(group => group.type === "tools" && group.items.some(item => item.pending)), [items, props.running]);
  const ref = useRef<HTMLDivElement>(null);
  // The view follows the newest record until the reader moves up, however little, or opens something large. Back at the end it follows again.
  const stick = useRef(true);
  const lastTop = useRef(0);
  const positioned = useRef<number | undefined>(undefined);
  const held = useRef(0);
  const [endHidden, setEndHidden] = useState(false);
  const below = () => ref.current!.scrollHeight - ref.current!.scrollTop - ref.current!.clientHeight;
  const following = () => {
    const selection = window.getSelection();
    return stick.current && !held.current && !!ref.current && !(selection && !selection.isCollapsed && ref.current.contains(selection.anchorNode));
  };
  const look = () => {
    const step = ref.current!.scrollTop - lastTop.current;
    lastTop.current += step;
    // New rows push the end away while the reader is still coming down: within five such steps of it counts as arrived.
    if (below() < Math.max(2, Math.min(80, step * 5))) stick.current = true;
    else if (step < 0) stick.current = false;
  };
  const toEnd = () => {
    ref.current!.scrollTop = ref.current!.scrollHeight;
    lastTop.current = ref.current!.scrollTop;
  };
  const follow = () => {
    stick.current = true;
    setFoldThrough(Infinity);
    toEnd();
  };
  const settle = () => {
    look();
    if (following() && below() >= 2) toEnd();
    setEndHidden(below() >= 80);
  };
  const lastSeen = useRef<number | undefined>(undefined);
  /** Leave the view alone until something has opened to its full height, or a message is on its way into view. */
  const hold = (ms: number) => {
    // A disclosure can push the end off screen without a scroll event.
    // Pin the current timeline before the result can fold an open log.
    const seq = lastSeen.current;
    if (seq !== undefined) setFoldThrough(limit => Math.min(limit, seq));
    clearTimeout(held.current);
    held.current = window.setTimeout(() => {
      held.current = 0;
      if (!ref.current) return;
      if (below() >= 80) stick.current = false;
      settle();
      if (stick.current) setFoldThrough(Infinity);
    }, ms);
  };
  // The viewport shrinks when a draft expands, a banner appears or a side pane
  // opens. Only readers already following the tail should move with it.
  useLayoutEffect(() => {
    const chat = ref.current;
    if (!chat) return;
    const observer = new ResizeObserver(settle);
    observer.observe(chat);
    return () => observer.disconnect();
  }, [props.meta?.id]);
  const last = props.events.at(-1)?.seq;
  useEffect(() => {
    const previous = lastSeen.current;
    lastSeen.current = last;
    // Only a new live record may trigger compaction. Keep all manually loaded
    // pages while the user is reading earlier messages or selecting a quote.
    if (props.events.length > 720 && last !== undefined && previous !== undefined && last > previous && following())
      props.refreshTail(following);
  }, [last]);
  const anchor = useRef<{ node?: Element; top: number; height: number } | null>(null);
  // Both the conversation and dispatch panel can request an earlier page.
  // Save the chat anchor just before inserting it, after any live traffic.
  useImperativeHandle(props.place, () => ({
    keep() {
      const el = ref.current;
      if (!el) return;
      const top = el.getBoundingClientRect().top;
      const node = Array.from(el.children).find((c) => c.hasAttribute("data-seq") && c.getBoundingClientRect().bottom >= top);
      anchor.current = { node, top: node?.getBoundingClientRect().top ?? 0, height: el.scrollHeight };
    },
    hold, follow,
  }), []);
  useLayoutEffect(() => {
    // Folding a tall timeline can move scrollTop upwards by several screens.
    // Don't interpret that layout change as the reader scrolling up.
    if (foldThrough === Infinity && following()) toEnd();
  }, [foldThrough]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const saved = anchor.current;
    if (saved) {
      anchor.current = null;
      stick.current = false;
      // Keep the first visible message in place. A grouped tool row may
      // merge across the boundary, so also support a height-based fallback.
      el.scrollTop += saved.node?.isConnected ? saved.node.getBoundingClientRect().top - saved.top : el.scrollHeight - saved.height;
    }
    // A long answer often ends in a table. Show the conclusion first, only
    // once per receipt, without overriding a reader or a jump to the end.
    const receipt = items.at(-1);
    if (receipt?.type === "result" && receipt.ev.seq !== positioned.current) {
      positioned.current = receipt.ev.seq;
      const latest = items.at(-2);
      if (latest?.type === "text" && latest.final && following()) {
        const answer = el.querySelector(`.final-reply[data-seq="${latest.ev.seq}"]`);
        if (answer && answer.clientHeight > el.clientHeight - 70) {
          el.scrollTop += answer.getBoundingClientRect().top - el.getBoundingClientRect().top - 16;
          lastTop.current = el.scrollTop;
          stick.current = false;
        }
      }
    }
    settle();
  }, [items]);
  const onScroll = () => {
    look();
    if (stick.current) setFoldThrough(Infinity);
    else if (foldThrough === Infinity && last !== undefined) setFoldThrough(last);
    setEndHidden(below() >= 80);
  };
  // Opening pushes the end away without a scroll event, and a tool log renders its rows only once it is open.
  const onClick = (e: React.MouseEvent) => {
    if ((e.target as Element).closest("summary")) hold(30);
  };

  // 局部标注: select text in a reply → 复制 / 标注; annotations are highlighted in the reply
  const [selMenu, setSelMenu] = useState<null | { x: number; y: number; quote: string; seq: number; noting: boolean }>(null);
  const [note, setNote] = useState("");
  const onMouseUp = () => {
    setTimeout(() => {
      const sel = window.getSelection();
      const q = sel?.toString().trim() ?? "";
      if (!sel || !q || sel.rangeCount === 0) return setSelMenu((m) => (m?.noting ? m : null));
      const range = sel.getRangeAt(0);
      const host = (range.commonAncestorContainer instanceof Element ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement)?.closest(".msg.claude");
      if (!host) return setSelMenu(null);
      const r = range.getBoundingClientRect();
      setNote("");
      // half the width of the note form, so that the menu never leaves the conversation
      const box = ref.current!.getBoundingClientRect();
      setSelMenu({ x: Math.max(box.left + 176, Math.min(r.left + r.width / 2, box.right - 176)), y: Math.max(r.top - 8, 60), quote: q.slice(0, 2000), seq: Number((host as HTMLElement).dataset.seq), noting: false });
    }, 0);
  };
  useEffect(() => {
    const hl = (CSS as any).highlights as Map<string, any> | undefined;
    const H = (window as any).Highlight;
    if (!hl || !H) return;
    const open: Range[] = [];
    const done: Range[] = [];
    for (const a of props.annots ?? []) {
      const host = ref.current?.querySelector(`.msg.claude[data-seq="${a.seq}"] .md`);
      const r = host && findRange(host, a.quote);
      if (r) (a.sent ? done : open).push(r);
    }
    hl.set("annot", new H(...open));
    hl.set("annot-done", new H(...done));
  }, [props.annots, items]);

  if (!props.meta) return <Welcome {...props.welcome} project={props.project} />;

  // Progress shares one thread. The conclusion has its own portrait and copy actions.
  let speaker: string | undefined;
  const conversation = (
    <div className="chat" ref={ref} onScroll={onScroll} onClick={onClick} onMouseUp={onMouseUp}>
      {props.earlier && (
        <button className="history-older linkbtn" disabled={props.earlier.state === "loading"} onClick={() => props.loadEarlier()}>
          {props.earlier.state === "loading" ? "正在读取…" : props.earlier.state === "failed" ? "读取失败，点此重试" : "加载更早的消息"}
        </button>
      )}
      {items.map(function renderItem(it: ChatRow): ReactNode {
        const seq = it.type === "tools" ? it.items[0].ev.seq : "seq" in it ? it.seq : it.ev.seq;
        switch (it.type) {
          case "process": {
            speaker = undefined;
            const steps = it.items.map(renderItem);
            speaker = undefined;
            const counts = [it.updates && it.updates + " 条进度", it.tools && it.tools + " 次工具调用", it.tasks && it.tasks + " 项委派"].filter(Boolean);
            return (
              <details key={"process-" + seq} className="turn-process">
                <summary>
                  <WorkspaceIcon name="log" size={16} />
                  工作过程
                  <span>{counts.join(" · ")}</span>
                  <WorkspaceIcon name="right" size={14} />
                </summary>
                <div className="process-steps">{steps}</div>
              </details>
            );
          }
          case "delivery":
            speaker = undefined;
            return (
              <div key={"delivery-" + seq} className="final-reply delivery-reply">
                <div className="msg-header"><WorkspaceIcon name="file" size={16} /><b>文件交付记录</b></div>
                <div>本轮有文件变更{it.files.length ? "，包括 " + it.files.slice(0, 4).join("、") + (it.files.length > 4 ? " 等" : "") : ""}。组长没有返回文字总结。</div>
              </div>
            );
          case "user":
            speaker = undefined;
            return (
              <div key={seq} data-seq={seq} className={"msg user" + (it.ev.steer ? " steer" : "")}>
                <div className="bubble">
                  {(it.ev.steer || it.ev.projectFrom) && <MessageTag ev={it.ev} acked={!!it.acked} live={props.running} />}
                  {it.ev.attachments?.length ? <Attachments list={it.ev.attachments} /> : null}
                  {it.ev.text}
                </div>
                <MsgTime t={it.ev.t} />
              </div>
            );
          case "text": {
            const t = stripVerdict(it.ev.text) || (it.final ? it.ev.text.trim() : "");
            if (!t) return null;
            const lead = it.ev.who ?? "claude";
            const again = !it.final && speaker === lead;
            speaker = lead;
            return (
              <div key={seq} data-seq={seq} className={"msg claude " + (it.final ? "final-reply" : again ? "thread cont" : "thread")}>
                <Avatar who={lead} size={28} />
                <div className="body">
                  <div className="msg-header">
                    <b>{who(lead).name}</b>
                    {it.final && <span className="reply-label">最终答复</span>}
                  </div>
                  <Md text={t} runId={props.meta!.id} />
                  <div className="msg-tools">
                    <button onClick={() => copyText(t)} title="复制这条回复（Markdown 原文）">
                      复制
                    </button>
                    <button onClick={(e) => copyText((e.currentTarget.closest(".body")?.querySelector(".md") as HTMLElement | null)?.innerText ?? t)} title="复制为纯文本">
                      复制纯文本
                    </button>
                    <MsgTime t={it.ev.t} />
                  </div>
                </div>
              </div>
            );
          }
          case "tools":
            return (
              <div key={seq} data-seq={seq} className="tools thread"
                data-live={(props.running && (it.items.some(item => item.pending) || (!hasPendingTools && it === items.at(-1)))) || undefined}>
                {toolSections(it.items).map((section, index, sections) => {
                  if (section.kind === "log") return (
                    <ToolLog key={section.items[0].ev.seq} items={section.items}
                      live={props.running && (section.items.some(item => item.pending) || (!hasPendingTools && it === items.at(-1) && index === sections.length - 1))} />
                  );
                  const { ev, result } = section.item;
                  if (section.kind === "mac") {
                    const report = result?.preview?.replace(/^.*?\[Mac 系统权限\]\s*/, "").split("。")[0];
                    return (
                      <div key={ev.seq} className="toolline mac-preflight" title={result?.preview}>
                        <span className="tname">{section.stopped ? "命令已暂停" : "Mac 权限检查"}</span>
                        {section.stopped && <span className="tsum" title={ev.cmd ?? ev.summary}>{ev.summary}</span>}
                        <span className={result?.isError ? "blocked" : ""}>{report || ev.summary}</span>
                        <button className="linkbtn mac-permission-link" onClick={e => props.onMacPermissions(e.currentTarget)}>检查系统权限</button>
                      </div>
                    );
                  }
                  return (
                    <Fragment key={ev.seq}>
                      <ToolLine item={section.item} />
                      {props.meta && ev.seq > transferred && (
                        <DenyCard toolId={ev.id} tool={ev.name} cmd={ev.cmd ?? ev.summary} meta={props.meta} project={props.project}
                          running={props.running} resolved={resolved.has("approval:" + ev.id)} />
                      )}
                    </Fragment>
                  );
                })}
              </div>
            );
          case "delegate": {
            const r = it.result;
            const card = props.assignments.get(it.ev.id)?.card;
            if (!card) return null;
            const state = taskState(card);
            const review = reviewSummary(card);
            const label = card.suspended || card.rework?.state === "held" ? state.label
              : it.ended ?? (r && !r.ok ? DELEGATE_STATUS[r.status] : undefined) ?? state.label;
            const elapsed = r?.durationSec ?? (it.endedT ? (it.endedT - it.ev.t) / 1000 : undefined);
            return (
              <div key={seq} data-seq={seq} id={"del-" + it.ev.id} className={"delegate thread " + it.ev.who} data-state={state.tone} style={acc(it.ev.who)}
                data-live={(props.running && card.status === "running" && !card.queued) || undefined}>
                <div className="dhead">
                  <Avatar who={it.ev.who} size={26} />
                  <span className="delegate-name">
                    <b>{who(it.ev.who).name}</b>
                    {DELEGATE_MODE[it.ev.mode ?? ""] && <span className="mode">{DELEGATE_MODE[it.ev.mode!]}</span>}
                  </span>
                  <span className={"pill " + state.tone}>{label}</span>
                  <span className="dmeta">
                    {elapsed !== undefined ? fmtSec(elapsed) : <Ticking since={it.ev.t} />}
                    {r ? ` · ${usageLabel(r.tokens, r.missingUsage)} · ${review ? "已写入 " + review.written + "/" + review.total : r.files.length} 个文件${r.model ? ` · ${r.model}` : ""}`
                      : card.status === "running" && card.liveTokens !== undefined ? ` · ${usageLabel(card.liveTokens)}` : ""}
                  </span>
                  {r?.resumed && <span className="mtag resumed" title="续接了本对话中该成员的上一次会话">续接上次</span>}
                </div>
                <details className="fold">
                  <summary><span>{it.ev.task.split("\n")[0].slice(0, 160)}</span></summary>
                  {it.ev.selection && <div className="sublabel">{it.ev.selection}</div>}
                  <pre className="task">{it.ev.task}</pre>
                  {r?.answer && (
                    <>
                      <div className="sublabel">{who(it.ev.who).name} 的回复</div>
                      <Md text={r.answer} runId={props.meta!.id} />
                    </>
                  )}
                </details>
                {card.status === "running" && (
                  <div className="live">
                    {it.detached ? <span className="act detached">转到后台继续，组长正在看你的引导，决定继续等还是取消</span> : null}
                    {card.queued ? <span className="act">{waitText(card, props.assignments)}</span> : props.authWait?.(it.ev.who) && !it.last ? (
                      <span className="act error">等待 {who(it.ev.who).name} 登录，登录后自动继续</span>
                    ) : it.last ? (
                      <span className={"act " + it.last.kind}><ActivityIcon kind={it.last.kind} />{it.last.text}</span>
                    ) : (
                      <span className="act">{who(it.ev.who).api ? "等待 API 返回…" : "启动中…"}</span>
                    )}
                  </div>
                )}
                {r && !r.ok && r.error && <div className="card-error">{r.error}</div>}
              </div>
            );
          }
          case "note":
            return (
              <div key={seq} data-seq={seq} className="note-line thread">
                <span className="nl-head">
                  {it.ev.kind === "decision" ? "优先级决定" : "留言"} · {it.ev.mine ? "本对话发出" : `来自「${it.ev.fromTitle}」`}
                </span>
                <span className="nl-text">{it.ev.text}</span>
              </div>
            );
          case "verdict": {
            const reviewed = props.assignments.get(it.ev.id ?? "");
            return (
              <div key={seq} data-seq={seq} className={"verdict-line thread " + (it.ev.pass ? "pass" : "fail")} title={it.ev.id && "委派编号 " + it.ev.id}>
                <WorkspaceIcon name={it.ev.pass ? "check" : "close"} size={18} />
                <b>{it.ev.pass ? "审查通过" : "需返工"}</b>
                {reviewed && <span className="reviewed">{who(reviewed.card.who).name} #{reviewed.task.number}</span>}
                {it.ev.text && <span>{it.ev.text}</span>}
              </div>
            );
          }
          case "result":
            speaker = undefined;
            return (
              <div key={"result-" + seq} data-seq={it.usedByReply ? undefined : seq} title={turnUsageDetails(it.ev)} className={"resultbar " + (it === pausedResult || it.aborted ? "steer" : it.ev.ok ? "ok" : "bad")}>
                {[
                  it === pausedResult ? pause : it.aborted ? "本轮统计" : it.ev.ok ? "本轮完成" : "本轮出错",
                  it.ev.durationSec !== undefined && "用时 " + fmtSec(it.ev.durationSec),
                  it.ev.turns && it.ev.turns + " 轮",
                  (it.ev.tokens !== undefined || it.ev.missingUsage) && who(it.ev.who ?? "claude").name + " " + usageLabel(it.ev.tokens, it.ev.missingUsage),
                ].filter(Boolean).join(" · ")}
              </div>
            );
          case "notice":
            return (
              <div key={seq} data-seq={seq} className={"notice-line" + (it.ev.warn ? " warn" : "")}>
                {it.ev.text}
              </div>
            );
          case "stderr":
            return (
              <div key={seq} data-seq={seq} className="stderr thread">
                <details className="fold">
                  <summary>诊断输出 {it.lines.length} 行</summary>
                  <pre>{it.lines.join("\n")}</pre>
                </details>
              </div>
            );
          case "exit":
            speaker = undefined;
            if (it === pausedExit && pausedResult?.type === "result") return null;
            return (
              <div key={seq} data-seq={seq} className="exitbox">
                <div className={"resultbar " + (it.ev.redirect || it === pausedExit ? "steer" : "bad")}>
                  {it === pausedExit ? pause : it.ev.redirect
                    ? "已打断这一轮，按你的新消息继续"
                    : it.ev.stopped
                      ? "已手动停止（整个进程树已结束）"
                      : it.ev.code === null
                        ? "组长进程未正常结束"
                        : `组长进程异常退出（代码 ${it.ev.code}）`}
                </div>
                {it.stderr.length > 0 && <pre className="exit-stderr">{it.stderr.join("\n")}</pre>}
              </div>
            );
        }
      })}
      {props.running &&
        (leadWaiting(props.events) ? (
          <div className="waiting-lead thread" title="委派结果返回后组长将继续处理"><span>组长在等成员完成委派</span></div>
        ) : (
          <div className="typing thread" title="组长正在思考或执行操作（消耗 token）">
            <span />
            <span />
            <span />
          </div>
        ))}
      {!props.running && props.meta.status === "interrupted" && (
        <div className="resumebar">
          <span>这个对话上次意外中断。继续前请先核对文件和待恢复任务。</span>
          <button className="btn small primary" onClick={() => props.onRecovery(props.meta!.id)}>查看恢复选项</button>
        </div>
      )}
    </div>
  );
  return (
    <>
      {conversation}
      {selMenu && (
        <div className="selmenu" style={{ left: selMenu.x, top: selMenu.y }}>
          {!selMenu.noting ? (
            <>
              <button
                onClick={() => {
                  copyText(selMenu.quote);
                  setSelMenu(null);
                }}
              >
                复制
              </button>
              <button onClick={() => setSelMenu({ ...selMenu, noting: true })} disabled={!props.onAnnotate}>
                标注
              </button>
            </>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                props.onAnnotate?.({ seq: selMenu.seq, quote: selMenu.quote, note: note.trim() });
                setSelMenu(null);
                window.getSelection()?.removeAllRanges();
              }}
            >
              <input autoFocus value={note} onChange={(e) => setNote(e.target.value)} placeholder="对这段的意见（回车添加）" onKeyDown={(e) => e.key === "Escape" && setSelMenu(null)} />
              <button type="submit">添加</button>
            </form>
          )}
        </div>
      )}
      {endHidden && (
        <button className="jump-latest" onClick={follow}>
          <WorkspaceIcon name="down" size={14} />回到最新
        </button>
      )}
    </>
  );
}

// ------------------------------------------------------------------ options
function loadOpts(key = "runOptions"): RunOptions {
  try {
    return savedModelOptions(JSON.parse(localStorage.getItem(key) ?? "{}"));
  } catch {
    return DEFAULT_OPTS;
  }
}

/** Composer permission and model choices. Narrow layouts show only their icons. */
function OptionsChips({
  quota,
  opts,
  setOpts,
  midway,
  agents,
  group,
  settings,
}: {
  settings: Partial<Settings>;
  quota: Quota;
  opts: RunOptions;
  setOpts: (o: RunOptions) => void;
  midway?: boolean;
  agents: AgentDef[];
  group?: WorkGroup;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<null | string>(null);
  const { entries, refresh } = useContext(ModelCatalogs);
  const labels = entries.claude?.labels ?? {};
  const models = entries.codex?.codex ?? [];
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(null);
    };
    const k = (e: KeyboardEvent) => e.key === "Escape" && setOpen(null);
    document.addEventListener("mousedown", h);
    document.addEventListener("keydown", k);
    return () => {
      document.removeEventListener("mousedown", h);
      document.removeEventListener("keydown", k);
    };
  }, [open]);
  const later = midway ? "（改动从下一轮生效）" : "";
  // Keep the permission visible before adding names to the model buttons.
  // Measure offscreen, independently of which labels are currently visible.
  const [level, setLevel] = useState(0);
  const m2Ref = useRef<HTMLDivElement>(null);
  const m1Ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = ref.current!;
    const m2 = m2Ref.current!;
    const m1 = m1Ref.current!;
    const check = () => {
      const available = box.clientWidth - 2;
      setLevel(m2.offsetWidth <= available ? 2 : m1.offsetWidth <= available ? 1 : 0);
    };
    check();
    const ro = new ResizeObserver(check);
    for (const el of [box, m2, m1]) ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const wide = level >= 1;
  const wc = wide ? " wide" : "";
  const awide = level >= 2;
  const toggle = (w: string) => setOpen((o) => (o === w ? null : w));
  // the work group's agents, lead first, in group order
  const memberIds = (group ? [group.lead, ...group.members.map((m) => m.id)] : []).filter(
    (x, i, l) => l.indexOf(x) === i && (x === "claude" || agents.some((a) => a.id === x && a.enabled)),
  );
  const other = (id: string) => agents.find((a) => a.id === id);
  useEffect(() => {
    if (!open?.startsWith("agent:")) return;
    const id = open.slice(6);
    if (modelChoice(id, opts, settings, other(id)).modelOk) refresh(id);
  }, [open, refresh]);
  useQuotaExpiry(Math.min(...Object.values(quota.apiBalances ?? {}).map(q => nextGlmChange(q))));
  const listedLevels = (id: string, model: string) =>
    catalogEfforts(id, model, models, entries[id]?.list) ?? glmEfforts(other(id)?.openai?.baseUrl, model);
  const choice = (id: string) => {
    const agent = other(id);
    const v = modelChoice(id, opts, settings, agent, listedLevels);
    const packs = quota.apiBalances?.[id];
    const route = !v.customModel ? glmPackModel(agent?.openai, packs) : undefined;
    // The pack decides the model, and the chosen level is fitted to it.
    return { ...v, route, level: route ? glmEffort(agent?.openai?.baseUrl, route, v.effort, packs?.packCatalog) : v.effort };
  };
  const agentName = (id: string) => (id === "claude" ? who(id).name : id === "codex" ? "ChatGPT" : (other(id)?.name ?? id));
  const modelName = (id: string, value: string) => {
    if (id === "claude") return claudeModelName(value, labels);
    if (!value) return toolDefault(entries[id]) || "由工具决定";
    if (id === "codex") return models.find((m) => m.slug === value)?.name ?? value;
    return value;
  };
  const describe = (id: string) => {
    const v = choice(id);
    const level = !v.level && listedLevels(id, v.route ?? v.model)?.length === 0 ? "固定" : effortName(id, v.level, other(id));
    const parts = [v.route ? "自动 · " + glmModelLabel(v.route) : v.modelOk ? modelName(id, v.model) : "", v.effortOk ? level : ""];
    return parts.filter(Boolean).join(" · ") || "由工具决定";
  };
  const agentShort = (id: string) => {
    const v = choice(id);
    if (v.custom) return describe(id);
    const key = v.model || "default";
    const version = id === "claude" && Object.hasOwn(labels, key) && labels[key];
    return version ? agentName(id) + " · " + version : agentName(id);
  };
  const agentChip = (id: string) => {
    const custom = choice(id).custom;
    const label = agentName(id) + (id === group?.lead ? "（组长）" : "") + " · " + (custom ? "" : "默认 · ") + describe(id);
    return (
      <button
        key={id}
        data-agent={id}
        className={"chip ichip" + (awide ? " wide" : "") + (open === "agent:" + id ? " open" : "")}
        onClick={() => toggle("agent:" + id)}
        title={label + later}
        aria-label={label}
        aria-expanded={open === "agent:" + id}
      >
        <AgentLogo id={id} a={other(id)} />
        {awide && <span className="ichip-label">{agentShort(id)}</span>}
        {custom && <span className="ichip-dot" aria-hidden />}
      </button>
    );
  };
  const agentPop = (id: string) => {
    const a = other(id);
    const v = choice(id);
    const source = id === "claude" ? claudeFamilies(labels) : id === "codex" ? models.map((m) => m.slug) : entries[id]?.list?.models ?? (entries[id]?.loading ? undefined : []);
    const auto = glmPackPriority(a?.openai);
    const optionsFor = (model: string) => {
      const nextLevels = id === "claude" ? claudeEfforts(model || v.defaultModel) : listedLevels(id, model || v.defaultModel);
      const reset = id === "codex" || (v.customEffort && nextLevels && !nextLevels.includes(v.customEffort));
      return setModelChoice(opts, id, { model, ...(reset ? { effort: "" } : {}) });
    };
    // While pinned, preview what selecting "自动" would actually do.
    const preview = auto && v.customModel ? glmPackModel(a?.openai, quota.apiBalances?.[id]) : v.route;
    const fallback = auto && !source?.length ? providerFor(a?.openai?.baseUrl)?.models : undefined;
    const values = [...(fallback ?? source ?? []), preview, v.defaultModel, v.customModel].filter((m): m is string => !!m);
    const list = [...new Map(values.map(m => [auto ? m.toLowerCase() : m, m])).values()];
    const levels = (model: string) =>
      id === "claude" ? claudeEfforts(model) : id === "codex" ? codexEfforts(model, models) : agentEfforts(a, model, entries[id]?.list);
    return (
      <div className="pop-group">
        <div className="model-head">
          <span className="pop-title">
            {agentName(id)}
            {group?.lead === id ? "（组长）" : ""}
          </span>
          {(v.modelOk || v.effortOk) && (
            <button
              className="model-default"
              type="button"
              aria-pressed={!v.custom}
              title="同时使用设置中的模型和强度，今后跟随设置变化"
              onClick={() => setOpts(setModelChoice(opts, id))}
            >
              {!v.custom && <WorkspaceIcon name="check" size={12} />}默认
            </button>
          )}
        </div>
        <label className="sel">
          模型
          <select
            value={v.customModel}
            disabled={!v.modelOk}
            title={v.route ? "按资源包自动选择 " + glmModelLabel(v.route) : v.modelOk ? modelName(id, v.model) : "参数模板中没有 {model}"}
            onChange={(e) => setOpts(optionsFor(e.target.value))}
          >
            <option value="">{auto ? "自动（" + (preview ? glmModelLabel(preview) : v.defaultModel) + "）" : v.modelOk ? "默认（" + modelName(id, v.defaultModel) + "）" : "不支持"}</option>
            {v.modelOk && !source && (
              <option disabled value="loading">
                正在读取可选模型…
              </option>
            )}
            {list.map((m) => (
              <option key={m} value={m}>
                {modelName(id, m)}
              </option>
            ))}
          </select>
        </label>
        <label className="sel">
          {id === "codex" ? "推理" : "思考"}
          <EffortPicker
            id={id}
            agent={a}
            value={v.customEffort}
            inherited={v.defaultEffort}
            disabled={!v.effortOk}
            options={levels(v.model)}
            onChange={(effort) => setOpts(setModelChoice(opts, id, { effort }))}
          />
        </label>
        <div className="muted small">
          {auto
            ? v.customModel ? "已指定模型。选择「自动」后恢复专属包优先。"
              : v.route ? "专属包从旧到新依次使用，全部用完后用 " + v.defaultModel + "。思考强度按各模型支持的档位就近调整。"
              : "没有可用的专属包，使用 " + v.defaultModel + "。"
            : !v.modelOk && !v.effortOk
            ? "该智能体的命令行模板不支持切换模型和强度。"
            : v.custom
              ? "点「默认」让模型和强度都跟随设置。"
              : "模型和强度跟随「设置 → 智能体」中的默认值。"}
        </div>
      </div>
    );
  };
  const perm: Permission = opts.permission ?? "whitelist";
  const full = perm === "full";
  const pickPerm = (p: Permission) => {
    setOpen(null);
    if (p === perm) return;
    if (p === "full" && !confirm(FULL_CONFIRM)) return;
    setOpts({ ...opts, permission: p });
  };
  const permChip = (
    <button
      className={"chip ichip perm" + wc + (full ? " danger" : "") + (open === "perm" ? " open" : "")}
      onClick={() => toggle("perm")}
      aria-expanded={open === "perm"}
      title={`权限：${PERM_INFO[perm].name}｜${PERM_INFO[perm].tip}${later}`}
      aria-label={`权限：${PERM_INFO[perm].name}`}
    >
      <Icon name={PERM_INFO[perm].icon} />
      {wide && <span className="ichip-label">{PERM_INFO[perm].name}</span>}
    </button>
  );
  const permPop = (
    <div className="pop-group perm-pop">
      <div className="pop-title">权限{midway ? "（这个对话）" : "（这个项目的新对话）"}</div>
      {PERMISSIONS.map((p) => (
        <button key={p} className={"perm-opt" + (p === perm ? " on" : "") + (p === "full" ? " danger" : "")} onClick={() => pickPerm(p)}>
          <Icon name={PERM_INFO[p].icon} />
          <b>{PERM_INFO[p].name}</b>
          {p === perm && <span className="wcheck" />}
          <span className="muted small">{PERM_INFO[p].tip}</span>
        </button>
      ))}
    </div>
  );
  const lbl = (t: string | null) =>
    t === null ? (
      <span className="chip ichip">
        <span className="ico-ph" />
      </span>
    ) : (
      <span className="chip ichip wide">
        <span className="ico-ph" />
        <span className="ichip-label">{t}</span>
      </span>
    );
  const measureRow = (r: typeof m2Ref, agentsToo: boolean) => (
    <div className="optchips-measure" ref={r} aria-hidden>
      {lbl(PERM_INFO[perm].name)}
      <span className="ichip-sep" />
      {memberIds.map((id) => (
        <Fragment key={id}>{lbl(agentsToo ? agentShort(id) : null)}</Fragment>
      ))}
    </div>
  );
  return (
    <div className="optchips" ref={ref}>
      <div className="chip-measures" aria-hidden>
        {measureRow(m2Ref, true)}
        {measureRow(m1Ref, false)}
      </div>
      <div className="chip-options">
        {permChip}
        <span className="ichip-sep" aria-hidden />
        {memberIds.map(agentChip)}
      </div>
      {open === "perm" && <div className="optpop perm">{permPop}</div>}
      {open?.startsWith("agent:") && (
        <div className="optpop agent">
          {agentPop(open.slice(6))}
          {midway && <div className="muted small">改动从下一轮生效</div>}
        </div>
      )}
    </div>
  );

}
const PERM_INFO: Record<Permission, { name: string; icon: "shield" | "bolt" | "plan" | "warn"; tip: string }> = {
  whitelist: { icon: "shield", name: "白名单", tip: "只自动运行少数安全命令（npm、node、git status…）；别的命令会在对话里问你「允许一次 / 本项目总是允许」" },
  auto: { icon: "bolt", name: "自动", tip: "Claude Code 的自动模式：普通命令经安全检查后直接运行，明显有风险的仍会被拒绝并问你" },
  plan: { icon: "plan", name: "计划", tip: "只读取和分析、给出计划，不改任何文件（ChatGPT 只读）；确认后再切到别的模式执行" },
  full: { icon: "warn", name: "完全权限", tip: "允许直接运行命令（docker、ssh、launchctl…），ChatGPT 不再有沙箱" + (IS_MAC ? "。屏幕录制和辅助功能仍需在系统中单独授权。" : "") },
};
const FULL_CONFIRM =
  "切换到「完全权限」？\n\n" +
  "智能体将可以用你这台电脑上的账号直接运行命令，无需逐次确认。它们可以删除或改动任何文件、使用 SSH 密钥、运行 docker / launchctl、推送代码等。ChatGPT 的委派也不再有沙箱，Gemini（Antigravity）也能运行命令。\n\n" +
  "只在你信任这个任务时使用。它只对你选择的对话生效（中途切换从下一条消息开始），随时可以点「完全权限」改回白名单。";
/** Line icons for the composer toolbar (currentColor). */
function Icon({ name }: { name: "shield" | "bolt" | "plan" | "warn" }) {
  const p: Record<string, ReactNode> = {
    shield: <path d="M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6l7-3z" />,
    bolt: <path d="M13 3L5 14h6l-1 7 8-11h-6l1-7z" />,
    plan: <><rect x="5" y="4" width="14" height="17" rx="2" /><path d="M9 4V3h6v1M8.5 10h7M8.5 14h7M8.5 18h4" /></>,
    warn: <><path d="M12 3.5L2.5 20h19L12 3.5z" /><path d="M12 10v4.5M12 17.2v.3" /></>,
  };
  return (
    <svg className="ico" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {p[name]}
    </svg>
  );
}

/** 「+」: attach files (copied) or hand paths to the agents in place. */
function AddMenu(props: { disabled: boolean; onFiles: () => void; onPaths: (kind: "dir" | "file") => void; onTyped: (p: string) => void }) {
  const [open, setOpen] = useState(false);
  const [typing, setTyping] = useState(false);
  const [txt, setTxt] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) {
        setOpen(false);
        setTyping(false);
      }
    };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open]);
  const pick = (f: () => void) => {
    setOpen(false);
    f();
  };
  return (
    <div className="addmenu" ref={ref}>
      <button className={"btn plus" + (open ? " open" : "")} disabled={props.disabled} onClick={() => setOpen((o) => !o)} title="添加文件或文件路径" aria-label="添加">
        <WorkspaceIcon name="plus" size={18} />
      </button>
      {open && (
        <div className="menu-pop">
          <button onClick={() => pick(props.onFiles)} title={`复制一份到应用的附件文件夹（也可以直接 ${MOD}+V 粘贴或拖进输入框）`}>
            <WorkspaceIcon name="attach" />
            <span>
              添加文件<small>复制一份交给组长，图片 ≤20 MB，文件 ≤50 MB</small>
            </span>
          </button>
          <button onClick={() => pick(() => props.onPaths("dir"))}>
            <WorkspaceIcon name="folder" />
            <span>
              添加文件夹路径<small>不复制，各位智能体原地访问（默认只读）</small>
            </span>
          </button>
          <button onClick={() => pick(() => props.onPaths("file"))}>
            <WorkspaceIcon name="file" />
            <span>
              添加文件路径<small>不复制，各位智能体原地访问（默认只读）</small>
            </span>
          </button>
          {typing ? (
            <div className="mi-input">
              <input
                autoFocus
                value={txt}
                placeholder="粘贴或输入完整路径，回车添加"
                onChange={(e) => setTxt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && txt.trim()) {
                    props.onTyped(txt.trim());
                    setTxt("");
                    setTyping(false);
                    setOpen(false);
                  } else if (e.key === "Escape") setTyping(false);
                }}
              />
            </div>
          ) : (
            <button onClick={() => setTyping(true)}>
              <WorkspaceIcon name="paste" />
              <span>
                输入或粘贴路径<small>例如 {IS_MAC ? "/Users/me/需求文档" : "D:\\资料\\需求文档"}</small>
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Paths handed to the agents in place, each with its access and a way to take it back. */
function GrantChips({ list, onChange }: { list: PathGrant[]; onChange: (l: PathGrant[]) => void }) {
  if (!list.length) return null;
  const short = (p: string) => (p.length > 46 ? "…" + p.slice(-44) : p);
  return (
    <div className="grants">
      {list.map((g) => (
        <span key={g.path} className={"grant" + (g.write ? " w" : "")}>
          <WorkspaceIcon name={g.kind === "dir" ? "folder" : "file"} size={14} />
          <span className="gpath" title={`${g.path}\n所有智能体都能${g.write ? "读取和修改" : "读取（不能修改）"}；这个对话里一直有效`}>
            {short(g.path)}
          </span>
          <button
            className="gmode"
            title="点击切换：只读 / 可修改"
            onClick={() => {
              if (!g.write && !confirm(`允许所有智能体修改「${g.path}」${g.kind === "dir" ? "里的文件" : ""}吗？\n（删除、覆盖都可能发生；只读更安全）`)) return;
              onChange(list.map((x) => (x.path === g.path ? { ...x, write: !x.write } : x)));
            }}
          >
            {g.write ? "可修改" : "只读"}
          </button>
          <button className="gx" title="移除（智能体不再能访问）" aria-label="移除路径" onClick={() => onChange(list.filter((x) => x.path !== g.path))}>
            <WorkspaceIcon name="close" size={12} />
          </button>
        </span>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ app
/** Below this window width the right panel is hidden until opened. */
const NARROW_PX = 1200;

function SideIcon({ side, open }: { side: "left" | "right"; open: boolean }) {
  const x = side === "left" ? 5.5 : 10.5;
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
      <path d={`M${x} 2.5v11`} />
      {open && <rect x={side === "left" ? 1.5 : x} y="2.5" width={side === "left" ? x - 1.5 : 14.5 - x} height="11" rx="2" fill="currentColor" opacity="0.25" stroke="none" />}
    </svg>
  );
}

function AppInner() {
  const [env, setEnv] = useState<EnvStatus | null>(null);
  const [runs, setRuns] = useState<RunMeta[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [boards, setBoards] = useState<Record<string, Board>>({});
  const [sel, setSel] = useState<Selection>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [earlier, setEarlier] = useState<EarlierPage | null>(null);
  /** Delegated work from before the loaded messages, for the dispatch panel. Undefined until it has been read. */
  const [before, setBefore] = useState<RunEvent[] | "failed">();
  const [wanted, setWanted] = useState<{ id: string }>();
  const chatPlace = useRef<ChatPlace>(null);
  const refreshing = useRef<symbol | null>(null);
  // Captured keys keep asynchronous attachments and send completions in the originating conversation.
  type Draft = {
    text: string;
    files: Attachment[];
    paths: PathGrant[];
    height?: number;
    groupId?: string;
    delivery?: "queue" | "steer" | "redirect";
    sending?: boolean;
    staging?: number;
    attachmentError?: string;
    sendError?: string;
  };
  const [drafts,setDrafts]=useState<Record<string,Draft>>({});
  const draftKey=sel?.kind==="run"?"run:"+sel.id:sel?.kind==="new"?"new:"+sel.projectId:"idle";
  const empty:Draft={text:"",files:[],paths:[]};
  const current=drafts[draftKey]??empty;
  const {text:draft,files:att}=current;
  const editDraft=(change:(d:Draft)=>Draft)=>setDrafts(all=>({...all,[draftKey]:change(all[draftKey]??empty)}));
  const setAtt=(update:(files:Attachment[])=>Attachment[])=>editDraft(d=>({...d,files:update(d.files),attachmentError:undefined}));
  const setDraft=(text:string)=>editDraft(d=>({...d,text}));
  // 局部标注 (remembered per conversation in this browser profile)
  const [annots, setAnnotsState] = useState<Annot[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("annots") ?? "[]");
    } catch {
      return [];
    }
  });
  const setAnnots = (f: (l: Annot[]) => Annot[]) =>
    setAnnotsState((l) => {
      const n = f(l).slice(-500);
      try {
        localStorage.setItem("annots", JSON.stringify(n));
      } catch {
        /* ignore */
      }
      return n;
    });
  const [dragOver, setDragOver] = useState(false);
  /** 建议指令 hidden with Esc: "run:seq" of the reply they belong to */
  const [hiddenSuggestions, setHiddenSuggestions] = useState("");
  const [error, setError] = useState<string | null>(null);
  const busy = !!current.sending || !!current.staging;
  const navigation = useRef(0);
  const [opts, setOptsState] = useState<RunOptions>(loadOpts);
  const [modelSettings, setModelSettings] = useState<Partial<Settings>>({});
  const [modal, setModal] = useState<ReactNode>(null);
  const [activity, setActivity] = useState<Activity>({ claude: 0, codex: 0, deepseek: 0 });
  const [quota, setQuota] = useState<Quota>({});
  const [auth, setAuth] = useState<AuthInfo | null>(null);
  const [agents, setAgents] = useState<AgentDef[]>([]);
  const [regVer, setRegVer] = useState(0);
  const [showSettings, setShowSettings] = useState<boolean | "groups" | "permissions" | "account" | "claude" | "codex" | "deepseek">(false);
  const [account, setAccount] = useState<AccountStatus>({ mode: "legacy", sync: "idle", legacyAvailable: false, profileEpoch: 0 });
  const [devices, setDevices] = useState<HandoffState>(emptyHandoffs);
  const userId = account.mode === "account" && account.sync !== "expired" ? account.user?.id : undefined;
  useEffect(() => {
    if (!userId) { setDevices(emptyHandoffs()); return; }
    let alive = true;
    const show = (next?: HandoffState) => { if (alive && next?.account === userId) setDevices(next); };
    const off = mao.onHandoffs(show);
    void mao.getHandoffs(true).then(show).catch(() => {});
    return () => { alive = false; off(); };
  }, [userId]);
  const handoffs = userId ? devices.account === userId ? devices : emptyHandoffs() : undefined;
  const incoming = handoffs?.jobs.find(j => j.status === "offered" && j.target === handoffs.devices.find(d => d.current)?.id)?.name;
  const [accountLoaded, setAccountLoaded] = useState(false);
  const [page, setPage] = useState<ControlPage>();
  const pageOpen = !!page;
  const { unseen, markSeen } = useUnseen(runs, pageOpen || showSettings || sel?.kind !== "run" ? null : sel.id);
  const inboxEntry = useRef(0);
  const openActions = (focusRun?: string) => setPage({ tab: "actions", focusRun, entry: ++inboxEntry.current });
  const [actionFocus, setActionFocus] = useState<ActionItem>();
  const actionAccount = account.mode + ":" + account.user?.id + ":" + account.profileEpoch;
  const modelCatalogs = useModelCatalogs(accountLoaded && account.mode !== "guest" ? actionAccount : "", agents, env, auth);
  const actions = useActions(projects, actionAccount);
  const coordination = useCoordination(accountLoaded && account.mode !== "guest" ? actionAccount : "", projects);
  const pending = useMemo(() => withCoordination(actions.items, coordination.plans, projects), [actions.items, coordination.plans, projects]);
  const permissionTrigger = useRef<HTMLButtonElement | null>(null);
  const [presets, setPresets] = useState<GroupPresets | null>(null);
  // Keep separate preferences for compact and wide windows.
  const remembered = (k: string, fallback = true) => {
    try {
      const saved = localStorage.getItem(k);
      return saved === null ? fallback : saved !== "0";
    } catch {
      return fallback;
    }
  };
  const [leftOpen, setLeftOpen] = useState(() => remembered("leftOpen"));
  const [rightOpen, setRightOpen] = useState(() => remembered("rightOpen"));
  const [narrow, setNarrow] = useState(() => window.innerWidth < NARROW_PX);
  const [narrowRightOpen, setNarrowRightOpen] = useState(() => remembered("rightOpenNarrow", false));
  useEffect(() => {
    const r = () => setNarrow(window.innerWidth < NARROW_PX);
    window.addEventListener("resize", r);
    return () => window.removeEventListener("resize", r);
  }, []);
  const keep = (k: string, v: boolean) => {
    try {
      localStorage.setItem(k, v ? "1" : "0");
    } catch {
      /* ignore */
    }
  };
  const toggleLeft = () =>
    setLeftOpen((o) => {
      keep("leftOpen", !o);
      return !o;
    });
  const toggleRight = () => {
    const setOpen = narrow ? setNarrowRightOpen : setRightOpen;
    setOpen((o) => {
      keep(narrow ? "rightOpenNarrow" : "rightOpen", !o);
      return !o;
    });
  };
  useEffect(() => {
    // Shortcuts never act on the workspace behind settings or an open dialog.
    const k = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.isComposing || showSettings || document.querySelector(".modal-bg")) return;
      if (e.key.toLowerCase() === "k" && !e.shiftKey) {
        e.preventDefault();
        if (!leftOpen) toggleLeft();
        requestAnimationFrame(() => {
          const input = document.querySelector<HTMLInputElement>("#project-search");
          input?.focus();
          input?.select();
        });
      } else if (e.key.toLowerCase() === "b") {
        e.preventDefault();
        if (!e.shiftKey) toggleLeft();
        else if (project || meta) toggleRight();
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  });
  const agentLoadVersion = useRef(0);
  const loadAgents = async (list?: AgentDef[]) => {
    const version = ++agentLoadVersion.current;
    const [l, avatars, settings] = await Promise.all([list ?? mao.listAgents(), mao.agentAvatars(), mao.getSettings()]);
    if (version !== agentLoadVersion.current) return;
    setRegistry(l, avatars, settings.claudeProfile);
    setAgents(l);
    setRegVer((v) => v + 1);
    mao.status().then(setEnv);
  };
  const selRef = useRef<string | null>(null);
  const evBuf = useRef<{ id: string; ev: RunEvent }[]>([]);
  const evFlush = useRef(0);
  const trayProject = useRef<string | null>(null);
  const selected = sel?.kind === "run" ? sel.id : null;
  selRef.current = selected;

  const setOpts = (o: RunOptions) => {
    editDraft((d) => ({ ...d, paths: o.paths ?? [] }));
    setOptsState({ ...o, paths: undefined });
    try {
      // permission is per project (Project.permission), never carried over globally
      const { paths: _p, permission: _m, allowOnce: _a, ...keep } = o;
      const key = account.mode === "account" ? "runOptions:" + account.user!.id : "runOptions";
      localStorage.setItem(key, JSON.stringify({ version: 2, overrides: keep }));
    } catch {
      /* ignore */
    }
  };
  const refreshEnv = () => mao.status().then(setEnv);

  useEffect(() => {
    refreshEnv();
    mao.listRuns().then(setRuns);
    mao.listProjects().then(async (ps) => {
      setProjects(ps);
      const entries = await Promise.all(ps.map(async (p) => [p.id, await mao.getBoard(p.id)] as const));
      // Live updates received during startup already supersede the initial snapshot.
      setBoards((current) => ({ ...Object.fromEntries(entries), ...current }));
    });
    mao.getActivity().then(setActivity);
    mao.getQuota().then(setQuota);
    mao.getGroupPresets().then(setPresets);
    mao.getAuth().then(setAuth);
    loadAgents();
    mao.getSettings().then(setModelSettings);
    mao.getAccount().then(setAccount).catch(() => setAccount({ mode: "guest", sync: "offline", legacyAvailable: false, profileEpoch: 0, error: "无法读取本机账号配置" })).finally(() => setAccountLoaded(true));
    // Dropping a file anywhere else must not navigate the window to it.
    const stopDrop = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
    };
    window.addEventListener("dragover", stopDrop);
    window.addEventListener("drop", stopDrop);
    const offs = [
      () => window.removeEventListener("dragover", stopDrop),
      () => window.removeEventListener("drop", stopDrop),
      mao.onAgentsChanged((l) => loadAgents(l)),
      mao.onAccountChanged(setAccount),
      mao.onAuth(setAuth),
      mao.onEnvChanged(refreshEnv),
      mao.onActivity(setActivity),
      mao.onQuota(setQuota),
      mao.onGroupPresets(setPresets),
      mao.onRunsChanged(setRuns),
      mao.onProjectsChanged(setProjects),
      mao.onBoardChanged((pid, b) => setBoards((bs) => ({ ...bs, [pid]: b }))),
      mao.onEvent((id, ev) => {
        progress.accept(id, ev);
        if (id !== selRef.current) return;
        // bursts of events (tool calls, streamed output) become one render per ~30 ms instead of one each (a timer, not a frame: hidden windows get no frames)
        evBuf.current.push({ id, ev });
        if (evFlush.current) return;
        evFlush.current = window.setTimeout(() => {
          evFlush.current = 0;
          const batch = evBuf.current.filter((x) => x.id === selRef.current).map((x) => x.ev);
          evBuf.current = [];
          if (!batch.length) return;
          setEvents((es) => {
            const out = [...es];
            for (const e of batch) if (!(out.length && out[out.length - 1].seq >= e.seq)) out.push(e);
            return out.length === es.length ? es : out;
          });
        }, 30);
      }),
      mao.onSelectRun((id) => selectRun(id)),
      // tray menu 「新对话」: in the project on screen, else the first one
      mao.onTrayNew(() => {
        const pid = trayProject.current;
        if (pid) newConversation(pid);
      }),
    ];
    return () => offs.forEach((f) => f());
  }, []);

  useEffect(() => {
    if (accountLoaded) mao.getSettings().then(setModelSettings);
  }, [accountLoaded, account.profileEpoch]);
  useEffect(() => {
    if (!accountLoaded) return;
    if (account.mode === "account" && account.user) setOptsState(loadOpts("runOptions:" + account.user.id));
    else if (account.mode === "legacy") setOptsState(loadOpts());
    else setOptsState({ ...DEFAULT_OPTS });
  }, [accountLoaded, account.mode, account.user?.id]);

  const showTail = (page: { events: RunEvent[]; olderCursor?: number }) => {
    setEarlier(page.olderCursor === undefined ? null : { cursor: page.olderCursor, state: "ready" });
    setEvents((prev) => {
      const last = page.events.at(-1)?.seq ?? 0;
      return [...page.events, ...prev.filter((e) => e.seq > last)];
    });
  };
  const refreshTail = async (stillFollowing: () => boolean) => {
    if (!selected || earlier?.state === "loading" || refreshing.current) return;
    const request = navigation.current;
    const token = Symbol();
    refreshing.current = token;
    try {
      const page = await mao.getRun(selected);
      if (page?.olderCursor === undefined) return;
      const work = await mao.getWork(selected, page.olderCursor);
      if (request !== navigation.current || refreshing.current !== token || !stillFollowing()) return;
      showTail(page);
      setBefore(work);
    } catch {
      // A failed background refresh leaves the complete live view in place.
    } finally {
      if (refreshing.current === token) refreshing.current = null;
    }
  };
  const readBefore = async (id: string, cursor: number | undefined) => {
    const request = navigation.current;
    const work = cursor === undefined ? [] : await mao.getWork(id, cursor).catch(() => "failed" as const);
    if (request === navigation.current) setBefore(work);
  };
  const selectRun = async (id: string, target?: ActionItem) => {
    setPage(undefined);
    setActionFocus(undefined);
    refreshing.current = null;
    const request = ++navigation.current;
    if (selRef.current !== id) {
      setEvents([]);
      setBefore(undefined);
    }
    setEarlier(null);
    setSel({ kind: "run", id });
    selRef.current = id;
    setError(null);
    try {
      const r = await mao.getRun(id);
      if (request !== navigation.current) return;
      if (!r) throw new Error("对话已不存在");
      if (target?.seq) {
        const all = new Map(r.events.map(e => [e.seq, e]));
        while (r.olderCursor !== undefined && !all.has(target.seq)) {
          const page = await mao.getRun(id, r.olderCursor);
          if (request !== navigation.current) return;
          if (!page || page.olderCursor === r.olderCursor) break;
          for (const e of page.events) if (!all.has(e.seq)) all.set(e.seq, e);
          r.olderCursor = page.olderCursor;
        }
        r.events = [...all.values()].sort((a, b) => a.seq - b.seq);
        if (target.taskId) {
          if (window.innerWidth < NARROW_PX) setNarrowRightOpen(true);
          else setRightOpen(true);
        }
        setActionFocus(target);
      }
      showTail(r);
      void readBefore(id, r.olderCursor);
    } catch (e) {
      if (request === navigation.current) setError("读取对话记录失败，重新选择该对话可重试。" + cleanError(e));
    }
  };
  const focusTask = useMemo(() => actionFocus?.taskId ? { id: actionFocus.taskId } : undefined, [actionFocus]);
  useEffect(() => {
    if (!actionFocus || actionFocus.runId !== selected) return;
    const frame = requestAnimationFrame(() => {
      if (actionFocus.archivedAt !== undefined) {
        const node = document.querySelector('[data-seq="' + actionFocus.seq + '"]');
        node?.closest<HTMLDetailsElement>(".turn-process")?.setAttribute("open", "");
        node?.scrollIntoView({ block: "center" });
      } else if (actionFocus.kind === "approval" && actionFocus.toolId) {
        const node = document.getElementById("approval-" + actionFocus.toolId);
        node?.focus({ preventScroll: true });
        node?.scrollIntoView({ block: "center" });
      } else if (actionFocus.kind === "question") document.querySelector("textarea")?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [actionFocus, selected]);
  /** One page, or as many as it takes to reach a record. */
  const loadEarlier = async (until?: number) => {
    if (!selected || !earlier || earlier.state === "loading") return;
    const request = navigation.current;
    refreshing.current = null;
    setEarlier({ ...earlier, state: "loading" });
    try {
      const older: RunEvent[] = [];
      let cursor: number | undefined = earlier.cursor;
      do {
        const page: Awaited<ReturnType<typeof mao.getRun>> = await mao.getRun(selected, cursor);
        if (request !== navigation.current) return;
        if (!page) throw new Error("对话已不存在");
        older.unshift(...page.events);
        cursor = page.olderCursor;
      } while (cursor !== undefined && until !== undefined && older[0].seq > until);
      chatPlace.current?.keep();
      setEvents((live) => {
        // Pending delegations can be present on both sides of the cursor.
        const all = new Map(older.map((e) => [e.seq, e]));
        for (const e of live) all.set(e.seq, e);
        return [...all.values()].sort((a, b) => a.seq - b.seq);
      });
      setEarlier(cursor === undefined ? null : { cursor, state: "ready" });
    } catch {
      if (request === navigation.current) setEarlier({ ...earlier, state: "failed" });
    }
  };
  /** 「原对话」 in the panel: the message can be many pages up. */
  const showMessage = async (id: string) => {
    if (!document.getElementById("del-" + id)) await loadEarlier(records.find((e) => e.k === "delegate" && e.id === id)?.seq);
    setWanted({ id });
  };
  useEffect(() => {
    const message = wanted && document.getElementById("del-" + wanted.id);
    if (!message) return;
    chatPlace.current?.hold(400);
    message.closest<HTMLDetailsElement>(".turn-process")?.setAttribute("open", "");
    reveal(message);
  }, [wanted]);
  const newConversation = (projectId: string) => {
    setPage(undefined);
    setActionFocus(undefined);
    navigation.current++;
    setEarlier(null);
    setSel({ kind: "new", projectId });
    selRef.current = null;
    setEvents([]);
    setBefore(undefined);
    setError(null);
  };

  const openTransfer = (source?: Project) => setModal(
    <TransferDialog source={source} agents={agents} onClose={() => setModal(null)} onImported={async (p) => {
      setModal(null);
      const latest = (await mao.listRuns().catch(() => [])).find(r => r.projectId === p.id && !r.archivedAt);
      if (latest) void selectRun(latest.id);
      else newConversation(p.id);
    }} />,
  );
  const openNewProject = () =>
    setModal(
      <NewProjectModal
        onClose={() => setModal(null)}
        onImport={() => openTransfer()}
        onCreated={(p) => {
          setModal(null);
          newConversation(p.id);
        }}
      />,
    );

  const meta = runs.find((r) => r.id === selected) ?? null;
  const projectId = meta?.projectId ?? (sel?.kind === "new" ? sel.projectId : null);
  trayProject.current = projectId ?? projects.find((p) => !p.removed)?.id ?? null;
  const project = projects.find((p) => p.id === projectId) ?? null;
  const version = handoffs && localVersion(handoffs, project?.id);
  const showRight = !pageOpen && !!(project || meta) && (narrow ? narrowRightOpen : rightOpen);
  const board = projectId ? boards[projectId] : undefined;
  const running = meta?.status === "running";
  const isNew = !meta;
  const othersRunning = runs.filter((r) => r.projectId && r.projectId === projectId && r.status === "running" && r.id !== meta?.id);

  const stage = async (work: () => Promise<StageResult>) => {
    if (current.sending) return;
    if (att.length >= MAX_COUNT) {
      editDraft((d) => ({ ...d, attachmentError: "每条消息最多附加 " + MAX_COUNT + " 个文件，请先移除部分附件" }));
      return;
    }
    editDraft((d) => ({ ...d, staging: (d.staging ?? 0) + 1, attachmentError: undefined, sendError: undefined }));
    let result: StageResult;
    try {
      result = await work();
    } catch (error) {
      result = { files: [], errors: [cleanError(error)] };
    }
    editDraft((d) => {
      const errors = [...result.errors];
      const files = [...d.files, ...result.files];
      if (files.length > MAX_COUNT) errors.push("每条消息最多附加 " + MAX_COUNT + " 个文件，多余的文件未添加");
      return {
        ...d,
        files: files.slice(0, MAX_COUNT),
        attachmentError: [d.attachmentError, ...errors].filter(Boolean).join("；") || undefined,
        staging: Math.max(0, (d.staging ?? 1) - 1),
      };
    });
  };
  const addFiles = (files: File[]) => files.length && stage(() => stageInput(mao, files));
  const canAttach = !!project && !current.sending;
  // Options shown under the input: the draft choice for a new conversation, the conversation's own otherwise.
  // A new conversation starts with the project's permission; choosing one there makes it the project's default.
  const shownOpts: RunOptions =
    isNew || !meta ? { ...opts, paths: current.paths, permission: project?.permission ?? "whitelist" } : { ...DEFAULT_OPTS, ...meta.options };
  const changeOpts = (o: RunOptions) => {
    if (isNew || !meta) {
      if (project && o.permission && o.permission !== (project.permission ?? "whitelist")) mao.setProjectPermission(project.id, o.permission).catch((e) => setError(cleanError(e)));
      return setOpts(o);
    }
    mao.setRunOptions(meta.id, o).catch((e) => setError(cleanError(e)));
  };
  const grants = shownOpts.paths ?? [];
  const setGrants = (l: PathGrant[]) => changeOpts({ ...shownOpts, paths: l });
  const addGrants = (checks: PathCheck[]) => {
    const cur = [...grants];
    const errs: string[] = [];
    for (const c of checks) {
      if (c.error) {
        errs.push(`${c.path}：${c.error}`);
        continue;
      }
      if (cur.some((g) => g.path.toLowerCase() === c.path.toLowerCase())) continue;
      if (c.warn && !confirm(`${c.warn}\n\n仍然把「${c.path}」交给所有智能体（只读）吗？`)) continue;
      cur.push({ path: c.path, kind: c.kind, write: false });
    }
    if (errs.length) setError(errs.join("；"));
    if (cur.length !== grants.length) setGrants(cur);
  };
  const hasAnnots = !!meta && annots.some((a) => a.runId === meta.id && !a.sent);
  /** Only Claude takes a message in the middle of a turn. */
  const ledByClaude = (run: RunMeta | null) => (run?.turnLead ?? run?.managedLead ?? resolveGroup(presets, run?.options?.groupId, agents)?.lead) === "claude";
  const selectedGroup = meta ? meta.options?.groupId : current.groupId ?? newGroupId(presets);
  const group = useMemo(() => meta?.managedLead ? managedGroup(agents, meta.managedLead, meta.coordinator)
    : resolveGroup(presets, selectedGroup, agents), [presets, selectedGroup, agents, meta?.managedLead, meta?.coordinator]);
  const needsGroup = !meta?.managedLead && (!group || group.id === LEGACY_GROUP_ID);
  const choices = useMemo(() => savedGroups(presets), [presets]);
  const pickGroup = (groupId: string) => {
    editDraft(d => ({ ...d, groupId: meta ? undefined : groupId, sendError: undefined }));
    if (meta) changeOpts({ ...shownOpts, groupId });
  };
  const liveLead = (meta?.turnLead ?? group?.lead) === "claude";
  const delivery = current.delivery === "redirect" ? "redirect" : !liveLead || current.delivery === "queue" ? "queue" : "steer";
  const send = async () => {
    // queued 局部标注 go first, as quotes, so the lead knows which part each comment is about
    const pending = meta ? annots.filter((a) => a.runId === meta.id && !a.sent) : [];
    const quoted = pending.length
      ? `[对你回复的局部标注]\n${pending.map((a, i) => `${i + 1}. 「${a.quote.replace(/\s+/g, " ").slice(0, 600)}」${a.note ? `\n   → ${a.note}` : ""}`).join("\n")}\n\n`
      : "";
    const text = (quoted + draft.trim()).trim();
    if ((!text && !att.length) || busy) return;
    if (project && !running && needsGroup) {
      if (!choices.length) setShowSettings("groups");
      else editDraft(d => ({ ...d, sendError: "请先选择工作组，草稿已保留" }));
      return;
    }
    setError(null);
    const origin = navigation.current;
    editDraft((d) => ({ ...d, sending: true, sendError: undefined }));
    try {
      if (running && meta) {
        await mao.steerRun(meta.id, text, att, delivery);
      } else if (!isNew) {
        await mao.sendMessage(meta!.id, text, att);
        if (origin === navigation.current) chatPlace.current?.follow();
      } else if (isNew) {
        if (!project) throw new Error("请先在左侧选择或新建一个项目");
        const m = await mao.startRun(
          text,
          project.id,
          { ...opts, paths: current.paths, permission: project.permission ?? "whitelist", groupId: group?.id ?? "" },
          att,
        );

        // An accepted message is independent of the subsequent history read.
        if (origin === navigation.current) void selectRun(m.id);
      }
      editDraft((d) => ({
        text: d.text === draft ? "" : d.text,
        files: d.files.filter((x) => !att.includes(x)),
        paths: d.paths === current.paths ? [] : d.paths,
        groupId: d.groupId === current.groupId ? undefined : d.groupId,
      }));
      if (pending.length) setAnnots((l) => l.map((a) => (pending.some((p) => p.id === a.id) ? { ...a, sent: true } : a)));
    } catch (e) {
      editDraft((d) => ({ ...d, sending: false, sendError: cleanError(e) }));
    }
  };

  const removeProject = (p: Project) =>
    setModal(
      <ConfirmModal
        title="从列表移除项目"
        confirm="移除"
        danger
        onClose={() => setModal(null)}
        onConfirm={async () => {
          await mao.removeProject(p.id);
          if (projectId === p.id) {
            navigation.current++;
            selRef.current = null;
            setSel(null);
            setEvents([]);
            setBefore(undefined);
          }
        }}
      >
        <p>
          要把项目「<b>{p.name}</b>」从列表里移除吗？
        </p>
        <p className="safe">不会删除磁盘上的任何文件：项目文件夹 {p.folder} 原样保留，对话记录也仍保存在 logs\runs\ 里。</p>
      </ConfirmModal>,
    );

  const leadNow = project ? (() => {
    const l = (running && meta?.turnLead) || group?.lead;
    if (!l || needsGroup && !running) return "选定的组长";
    return l === "claude" ? ` ${who(l).name} ` : ` ${agents.find((a) => a.id === l)?.name ?? l}（组长）`;
  })() : "组长";
  // Offered only while the box is empty or holds an unedited one of several, so Tab can never replace the user's own words.
  const suggested = useMemo(() => (running ? undefined : latestSuggestions(events)), [events, running]);
  const suggestionKey = meta && suggested ? meta.id + ":" + suggested.seq : "";
  const suggestions =
    suggested && project && !busy && suggestionKey !== hiddenSuggestions && (!draft || (suggested.items.length > 1 && suggested.items.includes(draft)))
      ? suggested.items
      : [];
  const chosen = suggestions.indexOf(draft);
  const offered = suggestions[(chosen + 1) % suggestions.length];
  const fillIn = (suggestion: string) => {
    setDraft(suggestion);
    document.querySelector<HTMLTextAreaElement>("#composer-message")?.focus();
  };
  // Reading and clicking in the reply takes the focus out of the field. The key shown beside a suggestion works then as well.
  useEffect(() => {
    if (!suggestions.length || showSettings || pageOpen || modal) return;
    const tab = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.defaultPrevented || document.activeElement !== document.body) return;
      e.preventDefault();
      fillIn(offered);
    };
    window.addEventListener("keydown", tab);
    return () => window.removeEventListener("keydown", tab);
  });
  const placeholder = !project
    ? "先在上面选一个项目，或新建一个"
    : isNew
      ? "描述你的任务，例如：用 TypeScript 写一个命令行待办事项工具，支持 add/list/done，并配上单元测试"
      : running
        ? delivery === "queue"
          ? `本轮结束后交给${leadNow}处理`
          : delivery === "redirect"
            ? "发送后立即停止本轮，按新要求继续"
            : "补充需求，组长做完当前这一步后接收"
        : `继续对${leadNow}说（会接着这个对话的上下文）`;

  // Draft text, selection and height change on every keystroke. Reuse the
  // surrounding panes until their own inputs change, including avatar updates.
  // Use the same assignment index and real-time total in all three panes.
  const records = useMemo(() => allWork(Array.isArray(before) ? before : [], events), [before, events]);
  const dispatch = useMemo(() => deriveTasks(deriveCards(records)), [records, regVer]);
  const usage = useMemo(
    () => dispatchUsage(dispatch, records, { tokens: meta?.tokens, cachedTokens: meta?.cachedTokens, missingUsage: meta?.missingUsage }, false),
    [dispatch, records, meta?.tokens, meta?.cachedTokens, meta?.missingUsage],
  );
  const chat = useMemo(
    () => (
      <ChatView
        key={navigation.current}
        onRecovery={openActions}
        onMacPermissions={trigger => {
          permissionTrigger.current = trigger;
          setShowSettings("permissions");
        }}
        refreshTail={refreshTail}
        earlier={earlier}
        place={chatPlace}
        loadEarlier={loadEarlier}
        assignments={dispatch.byId}
        events={events}
        running={running}
        meta={meta}
        project={project}
        annots={meta ? annots.filter((a) => a.runId === meta.id) : []}
        onAnnotate={meta ? (a) => setAnnots((l) => [...l, { ...a, id: Math.random().toString(36).slice(2), runId: meta.id }]) : undefined}
        welcome={{ projects, group, onPick: newConversation, onNewProject: openNewProject, onImport: () => openTransfer() }}
        authWait={(id) => !!auth?.[id] && auth[id].state !== "ok" && auth[id].state !== "missing" && auth[id].state !== "signed_out"}
      />
    ),
    [earlier, dispatch, events, running, meta, project, annots, projects, auth, regVer, group],
  );
  const panelScope = meta ? "run:" + meta.id : project ? "draft:" + project.id : undefined;
  const panel = useMemo(
    () => (
      <PresenceContext.Provider value={{ env, activity, quota, auth, agents }}>
      <DispatchPanel
        focusTask={focusTask}
        key={panelScope}
        scope={panelScope}
        visible={showRight && !showSettings}
        loading={before === undefined}
        retry={before === "failed" ? () => void readBefore(selected!, earlier?.cursor) : undefined}
        showMessage={showMessage}
        model={dispatch}
        agentModels={shownOpts.agentModels}
        usage={usage}
        meta={meta}
        project={project}
        events={records}
        running={running}
        board={board}
        runs={runs}
        quota={quota}
        auth={auth}
        agents={agents}
        presets={presets}
        group={group}
        onPickGroup={pickGroup}
        onManageGroups={() => setShowSettings("groups")}
        onOpenRun={selectRun}
      />
      </PresenceContext.Provider>
    ),
    [env, activity, panelScope, showRight, showSettings, earlier, before, records, dispatch, shownOpts.agentModels, usage, meta, project, running, board, runs, quota, auth, agents, presets, group, focusTask],
  );
  const sidebar = useMemo(
    () => (
      <Sidebar
        items={pending}
        unseen={unseen}
        onActions={openActions}
        controlOpen={pageOpen}
        onControl={() => setPage({ tab: "overview" })}
        incoming={incoming}
        onFolders={focusProject => setPage({ tab: "folders", focusProject })}
        projects={projects}
        runs={runs}
        boards={boards}
        currentUsage={usage.reported || usage.missing ? usageLabel(usage.reported ? usage.total : undefined, usage.missing) : ""}
        activity={activity}
        quota={quota}
        auth={auth}
        sel={pageOpen ? null : sel}
        onSelectRun={selectRun}
        onNewConversation={newConversation}
        onNewProject={openNewProject}
        onTransfer={openTransfer}
        onRename={(p) => setModal(<RenameModal project={p} onClose={() => setModal(null)} />)}
        onSettings={() => setShowSettings(true)}
        account={account}
        onAccount={() => setShowSettings("account")}
        onRemove={removeProject}
        env={env}
      />
    ),
    [projects, runs, boards, usage.total, usage.reported, usage.missing, activity, quota, auth, sel, env, projectId, regVer, account, pending, pageOpen, unseen, incoming],
  );

  const workspace = (
    <div inert={!!showSettings} className={"app" + (leftOpen ? "" : " left-closed") + (showRight ? "" : " right-closed")}>
      {sidebar}
      {page && <PresenceContext.Provider value={{ env, activity, quota, auth, agents }}><ControlCenter key={actionAccount} account={actionAccount} handoffs={handoffs} projects={projects} runs={runs} boards={boards}
        page={page} navigate={setPage} coordination={coordination} initialProject={project?.id} items={pending} error={actions.error}
        unseen={unseen} agents={agents} takesSteering={ledByClaude}
        reply={(text, runId) => <Md text={text} runId={runId} />}
        groups={choices} preferredGroup={newGroupId(presets)} manageGroups={() => setShowSettings("groups")}
        start={(text, p, groupId) => mao.startRun(text, p.id, { ...opts, permission: p.permission ?? "whitelist", groupId })}
        seen={markSeen} open={id => void selectRun(id)} jump={item => void selectRun(item.runId, item)}
        newProject={openNewProject} close={() => setPage(undefined)} /></PresenceContext.Provider>}
      <main className={"center" + (pageOpen ? " action-hidden" : "")} inert={pageOpen}>
        <header className="topbar">
          <button
            className="side-toggle"
            onClick={toggleLeft}
            title={(leftOpen ? "收起" : "展开") + "左侧栏（" + MOD + "+B）"}
            aria-label="左侧栏"
            aria-expanded={leftOpen}
          >
            <SideIcon side="left" open={leftOpen} />
          </button>
          <div className="top-heading">
            <div className="top-title" title={meta?.title}>
              {meta ? meta.title : project ? "新对话" : "项目工作区"}
            </div>
            {project && (
              <div className="top-sub" title={meta?.workdir ?? project.folder}>
                <span className="crumb">{project.name}</span>
                <span className="top-location">{meta?.workdir ?? project.folder}</span>
              </div>
            )}
          </div>
          {meta && (
            <div className="top-links">
              <button className="top-action" onClick={() => mao.openPath(meta.workdir)} title="打开目录" aria-label="打开目录">
                <WorkspaceIcon name="folder" size={15} /><span>打开目录</span>
              </button>
              <button className="top-action" onClick={() => mao.openRunLogs(meta.id)} title="运行记录" aria-label="运行记录">
                <WorkspaceIcon name="log" size={15} /><span>运行记录</span>
              </button>
            </div>
          )}
          {(project || meta) && (
            <button
              className={"side-toggle right" + (!showRight && running ? " busy" : "")}
              onClick={toggleRight}
              title={(showRight ? "收起" : "展开") + "分工面板（" + MOD + "+Shift+B）" + (!showRight && running ? " · 有任务进行中" : "")}
              aria-label="右侧面板"
              aria-expanded={showRight}
            >
              <SideIcon side="right" open={showRight} />
            </button>
          )}
        </header>
        <EnvBanner
          env={env}
          onRefresh={() => mao.status(true).then(setEnv)}
          group={needsGroup && !running ? undefined : group}
          onOpenPaths={setShowSettings}
        />
        <AuthBanner auth={auth} />
        {handoffs && version?.cloud && (version.stale || version.sending) &&
          <div className="handoff-banner" role="status"><WorkspaceIcon name="devices" size={16} />
            <span>{version.stale ? "这是旧副本，当前工作设备为「" + ownerName(handoffs, version.cloud) + "」。两边的新改动不会自动合并。" :
              "正在转移这个项目。打包后的新改动不会送到接收设备。"}</span>
            <button className="linkbtn" onClick={() => setPage({ tab: "folders" })}>查看交接</button>
          </div>}
        <UpdateBanner />
        <div className="chat-frame">{chat}</div>
        {suggestions.length > 0 && (
          <div className="suggestions" role="group" aria-label="建议指令">
            <div className="suggestions-head">
              建议指令
              <button type="button" title="收起（Esc）" aria-label="收起建议" onClick={() => setHiddenSuggestions(suggestionKey)}>
                <WorkspaceIcon name="close" size={12} />
              </button>
            </div>
            {suggestions.map((s, i) => (
              <button
                key={s}
                type="button"
                className={"suggestion" + (i === Math.max(chosen, 0) ? " current" : "")}
                aria-pressed={i === chosen}
                title={s + "\n点击填入输入框，修改后再发送"}
                onClick={() => fillIn(s)}
              >
                <span>{s}</span>
                <small>
                  {i === chosen ? (
                    <WorkspaceIcon name="check" size={14} />
                  ) : (
                    s === offered && (
                      <>
                        <kbd>Tab</kbd> {chosen < 0 ? "填入" : "换这条"}
                      </>
                    )
                  )}
                </small>
              </button>
            ))}
          </div>
        )}
        <div
          hidden={!project && !meta}
          className={"composer" + (dragOver ? " drag" : "")}
          onDragOver={(e) => {
            if (!canAttach || !e.dataTransfer.types.includes("Files")) return;
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            if (canAttach) addFiles(Array.from(e.dataTransfer.files));
          }}
        >
          <div className="composer-extras">
            {(error || current.sendError || current.attachmentError) && (
              <div role="alert" className="composer-error">
                {error || current.sendError || current.attachmentError}
              </div>
            )}
            {!!current.staging && (
              <div role="status" className="attachment-progress">
                正在准备附件，可以继续编辑…
              </div>
            )}
            {othersRunning.length > 0 && !running && (
              <div className="composer-warn">
                这个项目里还有 {othersRunning.length} 个对话正在运行（{othersRunning.map((r) => `「${r.title}」`).join("、")}），它们和这里共用同一个文件夹。
                组长会先查看项目看板，登记要改的文件。遇到冲突时，组长会决定排队、先做其他任务或协商，处理结果显示在右侧「项目动态」里。
              </div>
            )}
            {project && !running && needsGroup && presets && (
              <div className="group-prompt">
                <span>{choices.length ? (meta ? "继续前请重新选择工作组" : "本次对话的工作组") : "请先创建工作组，选择组长和成员"}</span>
                {choices.length > 0 && (
                  <select value="" aria-label="本次工作组" onChange={e => pickGroup(e.target.value)}>
                    <option value="" disabled>选择工作组</option>
                    {choices.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                  </select>
                )}
                <button type="button" className="linkbtn" onClick={() => setShowSettings("groups")}>{choices.length ? "管理预设" : "创建工作组"}</button>
              </div>
            )}
            <GrantChips list={grants} onChange={setGrants} />
            {meta && annots.some((a) => a.runId === meta.id && !a.sent) && (
              <div className="annot-chips">
                {annots
                  .filter((a) => a.runId === meta.id && !a.sent)
                  .map((a) => (
                    <div key={a.id} className="annot-chip" title={a.quote}>
                      <span className="aq">「{a.quote.length > 40 ? a.quote.slice(0, 40) + "…" : a.quote}」</span>
                      <input
                        value={a.note}
                        placeholder="写点意见（可选）"
                        onChange={(e) => setAnnots((l) => l.map((x) => (x.id === a.id ? { ...x, note: e.target.value } : x)))}
                      />
                      <button onClick={() => setAnnots((l) => l.filter((x) => x.id !== a.id))} aria-label="删除标注" title="删除这条标注">
                        <WorkspaceIcon name="close" size={12} />
                      </button>
                    </div>
                  ))}
                <span className="muted small">会随下一条消息一起发送</span>
              </div>
            )}
            {att.length > 0 && <Attachments list={att} onRemove={(a) => setAtt((l) => l.filter((x) => x.path !== a.path))} />}
          </div>
          <ComposerInput
            key={draftKey}
            height={current.height}
            onHeightChange={(height) => editDraft((d) => ({ ...d, height }))}
            value={draft}
            disabled={!project}
            placeholder={placeholder}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files);
              if (!files.length || !canAttach) return;
              e.preventDefault();
              addFiles(files);
            }}
            onKeyDown={(e) => {
              const plain = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !e.nativeEvent.isComposing && e.keyCode !== 229;
              if (plain && suggestions.length && (e.key === "Tab" || e.key === "Escape")) {
                // Tab: the first suggestion, then the next one. With nothing to offer it moves the focus as usual.
                if (e.key === "Escape") setHiddenSuggestions(suggestionKey);
                else setDraft(offered);
                e.preventDefault();
                return;
              }
              // Enter sends (mid-task: straight into the running task); Shift+Enter = new line; not while an input method is composing
              if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                send();
              }
            }}
          />
          <div className="composer-actions">
            <AddMenu
              disabled={!canAttach}
              onFiles={() => stage(() => mao.pickAttachments())}
              onPaths={(k) => mao.pickPaths(k).then(addGrants)}
              onTyped={(p) => mao.checkPath(p.replace(/^["']|["']$/g, "")).then((c) => addGrants([c]))}
            />
            {project && (
              <OptionsChips
                key={draftKey}
                quota={quota}
                settings={modelSettings}
                opts={shownOpts}
                setOpts={changeOpts}
                midway={!isNew}
                agents={agents}
                group={group}
              />
            )}
            {running ? (
              <>
                <select
                  aria-label="消息发送方式"
                  className="delivery"
                  value={delivery}
                  onChange={(e) => {
                    const next = e.target.value as Draft["delivery"];
                    editDraft((d) => ({ ...d, delivery: next }));
                  }}
                >
                  {liveLead && <option value="steer">补充要求</option>}
                  <option value="queue">下一轮执行</option>
                  <option value="redirect">立即改向</option>
                </select>
                <button
                  className={"btn send-action " + (delivery === "redirect" ? "danger" : "primary")}
                  title={SEND_KEYS}
                  onClick={() => send()}
                  disabled={(!draft.trim() && !att.length && !hasAnnots) || busy}
                >
                  {delivery === "redirect" ? "打断并发送" : delivery === "queue" ? "排队发送" : "发送"}<WorkspaceIcon name="send" size={14} />
                </button>
                <button className="btn stop-action" onClick={() => meta && mao.stopRun(meta.id)} title="停止本轮全部任务" aria-label="停止本轮全部任务">
                  <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">
                    <rect x="3" y="3" width="10" height="10" rx="2.5" />
                  </svg>
                </button>
              </>
            ) : (
              <button className="btn primary send-action" title={SEND_KEYS} onClick={() => send()} disabled={(!draft.trim() && !att.length && !hasAnnots) || busy}>
                {current.staging ? "准备中…" : current.sending ? "启动中…" : isNew ? "开始" : "继续"}<WorkspaceIcon name="send" size={14} />
              </button>
            )}
          </div>
        </div>
      </main>
      {panel}
      {modal}
    </div>
  );
  return (
    <ModelCatalogs.Provider value={modelCatalogs}>
      {!accountLoaded ? <div className="account-landing" aria-label="正在加载账号" /> : account.mode === "guest" ? (
        <div className="account-landing" inert={!!showSettings}>
          <button className="btn account-settings-link" onClick={() => setShowSettings(true)}><WorkspaceIcon name="settings" /> 设置</button>
          <div className="account-landing-card"><img src={STUDIO_ICON} alt="" className="account-app-icon" /><AccountPage status={account} onStatus={setAccount} /></div>
          <UpdateBanner />
        </div>
      ) : workspace}
      {showSettings && (
        <SettingsPage
          agents={agents}
          quota={quota}
          presets={presets}
          account={account}
          onAccount={setAccount}
          focus={showSettings === "groups" || showSettings === "permissions" || showSettings === "account" ? showSettings : undefined}
          initialAgent={typeof showSettings === "string" && showSettings !== "groups" && showSettings !== "permissions" && showSettings !== "account" ? showSettings : undefined}
          onClose={() => {
            setShowSettings(false);
            requestAnimationFrame(() => {
              const selector = showSettings === "groups" ? ".wg-head .linkbtn" : ".side-settings";
              const trigger = permissionTrigger.current;
              permissionTrigger.current = null;
              (trigger?.isConnected ? trigger : document.querySelector<HTMLButtonElement>(selector))?.focus({ preventScroll: true });
            });
            mao.getSettings().then(setModelSettings);
          }}
        />
      )}
    </ModelCatalogs.Provider>
  );

}

export default function App() {
  return (
    <ErrorBoundary>
      <AppInner />
    </ErrorBoundary>
  );
}
