import { Component, Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import logoClaude from "./brand/claude.svg";
import logoOpenAI from "./brand/openai.svg";
import logoGemini from "./brand/gemini.svg";
import logoDeepseek from "./brand/deepseek.svg";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { PERMISSIONS } from "../../shared/types";
import { DEFAULT_OPTS, modelChoice, savedModelOptions, setModelChoice } from "../../shared/models";
import { shown } from "./privacy";
import { previewOf, stageInput } from "./attachments";
import { MAX_COUNT } from "../../shared/attachmentLimits";
import { DEFAULT_GROUP_ID, allGroups, newGroupId, resolveGroup, type GroupPresets } from "../../shared/groups";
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
  CodexModel,
  EnvStatus,
  MaoApi,
  PathGrant,
  Project,
  Quota,
  RunEvent,
  RunMeta,
  RunOptions,
  PathCheck,
  SubQuota,
} from "../../shared/types";
import { SettingsPage } from "./Settings";
import { WorkspaceIcon } from "./WorkspaceIcon";
import { useUpdateStatus } from "./useUpdateStatus";
import { ComposerInput } from "./ComposerInput";
import {
  ACT_ICON,
  AGENT_ORDER,
  EFFORT_TEXT,
  deriveCards,
  taskState,
  deriveLead,
  fmtSec,
  fmtTokens,
  setRegistry,
  who,
  type Activity as WorkerAct,
  type Card,
} from "./derive";

/** Short role labels for the built-ins (the registry text is longer, used in tooltips). */
const WHO_SHORT: Record<string, string> = { claude: "组长 · 规划 / 审查 / 测试", codex: "组员", deepseek: "组员 · 改动需审查" };
import claudeAvatar from "./assets/avatars/claude.png";
import codexAvatar from "./assets/avatars/codex.png";
import deepseekAvatar from "./assets/avatars/deepseek.png";
import geminiAvatar from "./assets/avatars/gemini.png";

declare global {
  interface Window {
    mao: MaoApi;
  }
}
const mao = window.mao;

export const APP_NAME = "Claude 的工作室";

type Who = string;
export const BUILTIN_AVATARS: Record<string, string> = { claude: claudeAvatar, codex: codexAvatar, deepseek: deepseekAvatar, gemini: geminiAvatar };
/** CSS variable carrying the agent's colour (borders, rings, accents). */
const acc = (id: string) => ({ ["--ac" as any]: who(id).color }) as React.CSSProperties;

const STATUS_TEXT: Record<RunMeta["status"], string> = {
  running: "运行中",
  done: "完成",
  failed: "失败",
  stopped: "已停止",
  interrupted: "已中断",
};

const DELEGATE_STATUS: Record<string, string> = { timeout: "超时", spawn_error: "启动失败", error: "出错", failed: "失败", cancelled: "已取消" };

export function Avatar({ who: id, size = 26 }: { who: Who; size?: number }) {
  const info = who(id);
  const src = id === "claude" ? claudeAvatar : (info.avatar ?? BUILTIN_AVATARS[id]);
  const style = { width: size, height: size, ...acc(id) };
  if (!src)
    return (
      <span className={"avatar img letter " + id} title={info.name} style={{ ...style, background: info.color, fontSize: Math.max(10, size * 0.45) }}>
        {info.name.slice(0, 1).toUpperCase()}
      </span>
    );
  return <img className={"avatar img " + id} src={src} alt={info.name} title={info.name} style={style} draggable={false} />;
}

/**
 * Is the lead just waiting on delegated work (no model turn, no tokens) rather than working? True when a
 * delegation is still out and the lead's last action was that delegation or a wait tool.
 */
export function leadWaiting(events: RunEvent[]): boolean {
  let lastIsWait = false;
  const open = new Set<string>();
  for (const e of events) {
    if (e.k === "exit" || (e.k === "user" && !e.steer)) {
      open.clear();
      lastIsWait = false;
    } else if (e.k === "delegate") {
      open.add(e.id);
      lastIsWait = e.blocking!==false;
    } else if (e.k === "delegate_result") open.delete(e.id);
    else if (e.k === "tool") lastIsWait = /(^|__)(wait_delegation|wait_for_files|wait_any|wait_all)$/.test(e.name);
    else if (e.k === "text") lastIsWait = false;
  }
  return open.size > 0 && lastIsWait;
}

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

/** Compact name for cards and chips: ChatGPT → GPT. */
const shortName = (id: string) => (id === "codex" ? "GPT" : who(id).name);

/** Copy to the clipboard as shown on screen (user-name paths redacted), with a short 「已复制」 toast. */
async function copyText(t: string) {
  try {
    await navigator.clipboard.writeText(shown(t));
    toast("已复制");
  } catch {
    toast("复制失败");
  }
}
function toast(msg: string) {
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.classList.add("out"), 1100);
  setTimeout(() => el.remove(), 1500);
}

// memo: a long chat re-renders on every new event; unchanged messages skip markdown and DOM work
const Md = memo(function Md({ text }: { text: string }) {
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true, breaks: true }) as string), [text]);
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
  // Links open in the system browser (the main process also blocks navigating this window away).
  const onClick = (e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href") ?? "";
    if (/^(https?|mailto):/i.test(href)) mao.openLink(href);
  };
  return <div className="md" ref={ref} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
});

/** A running timer that re-renders only itself (not the whole chat) every second. */
function Ticking({ since }: { since: number }) {
  const now = useNow(true);
  return <>{fmtSec((now - since) / 1000)}</>;
}

function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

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

const runTokens = (r: RunMeta) => Object.values(r.tokens ?? {}).reduce((a, b) => a + (b ?? 0), 0);

const TOOL_LABEL: Record<string, string> = {
  submit_tasks: "批量委派",
  submit_task: "委派",
  wait_all: "等待全部",
  wait_any: "等待任一",
  browser_navigate: "🌐 打开网页",
  tabs_context_mcp: "🌐 查看标签页",
  tabs_create_mcp: "🌐 新标签页",
  navigate: "🌐 打开网页",
  read_page: "🌐 读取页面",
  get_page_text: "🌐 读取文字",
  find: "🌐 查找元素",
  computer: "🌐 操作页面",
  form_input: "🌐 填表",
  javascript_tool: "🌐 运行脚本",
  browser_batch: "🌐 连续操作",
  list_connected_browsers: "🌐 查看已连接的浏览器",
  browser_navigate_back: "🌐 后退",
  browser_snapshot: "🌐 读取页面",
  browser_click: "🌐 点击",
  browser_type: "🌐 输入",
  browser_fill_form: "🌐 填表",
  browser_select_option: "🌐 选择",
  browser_press_key: "🌐 按键",
  browser_hover: "🌐 悬停",
  browser_take_screenshot: "🌐 截图",
  browser_wait_for: "🌐 等待",
  browser_tabs: "🌐 标签页",
  browser_close: "🌐 关闭浏览器",
  browser_evaluate: "🌐 运行脚本",
  browser_file_upload: "🌐 上传文件",
  browser_handle_dialog: "🌐 处理弹窗",
  wait_delegation: "继续等待后台委派",
  cancel_delegation: "取消委派",
  project_status: "查看项目看板",
  claim_files: "占用文件",
  release_files: "释放文件",
  wait_for_files: "排队等待",
  post_note: "留言",
  read_notes: "读留言",
};

/** A command refused by the permission rules (not a command that ran and failed). */
const isDenied = (preview: string) => /denied|not allowed|permission|don't ask mode|requires approval/i.test(preview) && !/exit code/i.test(preview);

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
function DenyCard({ tool, cmd, meta, project, running }: { tool: string; cmd: string; meta: RunMeta; project: Project | null; running: boolean }) {
  const { rules, names } = commandRules(tool, cmd);
  const [state, setState] = useState<"" | "once" | "project" | "no" | "busy">("");
  const [err, setErr] = useState("");
  const always = !!project && rules.length > 0 && rules.every((r) => project.allowRules?.includes(r));
  if (!rules.length || meta.options?.permission === "full") return null;
  const go = async (scope: "once" | "project") => {
    setState("busy");
    setErr("");
    try {
      if (scope === "project" && project) await mao.setProjectRules(project.id, rules, true);
      else await mao.setRunOptions(meta.id, { ...DEFAULT_OPTS, ...meta.options, allowOnce: rules });
      const what = scope === "project" ? "以后在这个项目里都允许" : "只允许这一次";
      // a running claude keeps the permissions it started with: restart it (redirect) so the rule applies
      await mao.steerRun(meta.id, `[权限] 已允许运行这条命令（${what}）：\n${cmd}\n请重新运行它，然后继续之前的工作。`, undefined, "redirect");
      setState(scope);
    } catch (e) {
      setErr(cleanError(e));
      setState("");
    }
  };
  if (state === "no") return <div className="denycard done small muted">已拒绝。</div>;
  if (state === "once" || state === "project" || always)
    return <div className="denycard done small ok-text">✓ 已允许{state === "once" ? "这一次" : "（本项目总是允许 " + names.join("、") + "）"}</div>;
  return (
    <div className="denycard">
      <span className="small">这条命令需要你允许：</span>
      <button className="btn small primary" disabled={state === "busy"} onClick={() => go("once")} title={running ? "会打断 Claude 当前这一步，带着这个权限重新开始" : undefined}>
        允许一次
      </button>
      {project && (
        <button className="btn small" disabled={state === "busy"} onClick={() => go("project")} title={rules.join("  ")}>
          本项目总是允许 {names.join("、")}
        </button>
      )}
      <button className="btn small" disabled={state === "busy"} onClick={() => setState("no")}>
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

function cleanError(e: any) {
  return String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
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
export const IS_MAC = /Mac/i.test(navigator.platform || navigator.userAgent);
const MOD = IS_MAC ? "⌘" : "Ctrl";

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

function NewProjectModal({ onClose, onCreated }: { onClose: () => void; onCreated: (p: Project) => void }) {
  const [name, setName] = useState("");
  const [folder, setFolder] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const pickExisting = async () => {
    const d = await mao.pickDir(folder || undefined);
    if (d) {
      setFolder(d);
      if (!name.trim()) setName(d.split(/[\\/]/).filter(Boolean).pop() ?? "");
    }
  };
  const makeNew = async () => {
    setErr(null);
    if (!name.trim()) return setErr("先填项目名称，新文件夹会用这个名字");
    const parent = await mao.pickDir(undefined);
    if (!parent) return;
    try {
      setFolder(await mao.createFolder(parent, name));
    } catch (e) {
      setErr(cleanError(e));
    }
  };
  const create = async () => {
    setErr(null);
    try {
      onCreated(await mao.createProject(name, folder));
    } catch (e) {
      setErr(cleanError(e));
    }
  };
  return (
    <Modal title="新项目" onClose={onClose}>
      <label className="field">
        <span>项目名称</span>
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：我的博客" onKeyDown={(e) => e.key === "Enter" && folder && create()} />
      </label>
      <div className="field">
        <span>项目文件夹（这个项目的所有对话都在这里工作，可以是空文件夹）</span>
        <div className="folderbox" title={folder}>
          {folder || <i>未选择</i>}
        </div>
        <div className="row">
          <button className="btn" onClick={pickExisting}>
            选择已有文件夹…
          </button>
          <button className="btn" onClick={makeNew} title="选一个上级文件夹，在里面新建一个以项目名称命名的文件夹">
            新建文件夹…
          </button>
        </div>
      </div>
      {err && <div className="modal-err">⚠ {err}</div>}
      <div className="modal-actions">
        <button className="btn" onClick={onClose}>
          取消
        </button>
        <button className="btn primary" disabled={!name.trim() || !folder} onClick={create}>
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
      {err && <div className="modal-err">⚠ {err}</div>}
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
/** Presence of an agent: off (not available) / on (available) / busy (working in some run). */
function quotaTip(w: Who, q: Quota): string {
  // subscription usage is not shown (it changes all the time); the lead still weighs it when dispatching
  if (w !== "deepseek") return "";
  const d = q.deepseek;
  return d?.balances.length ? `\n余额：${d.balances.map((b) => `${b.total} ${b.currency}`).join(" / ")}` : "\n余额：未读取";
}

function presence(w: Who, env: EnvStatus | null, act: Activity, q: Quota, auth?: AuthInfo): { state: "off" | "on" | "busy"; tip: string } {
  const a = w === "deepseek" ? undefined : auth?.[w];
  // (registry agents with a login command share the same auth mechanism)
  if (env && a && a.state !== "ok") {
    const why = a.state === "timeout" ? "登录等待超时" : a.state === "cancelled" ? "已取消登录" : (a.reason ?? "需要登录");
    return { state: "off", tip: `${who(w).name}：需要登录（${why}）` };
  }
  const r = presenceBase(w, env, act);
  return { ...r, tip: r.tip + (env ? quotaTip(w, q) : "") };
}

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
                : `${name} ${s.state === "timeout" ? "等待登录超时" : "登录已取消"}。排队的任务没有执行，Claude 会决定改派给其他成员还是稍后重试。`}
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

function presenceBase(w: Who, env: EnvStatus | null, act: Activity): { state: "off" | "on" | "busy"; tip: string } {
  if (!env) return { state: "off", tip: `${who(w).name}：检测中…` };
  let ok: boolean;
  let why = "";
  if (w === "claude") {
    ok = !!env.claude;
    why = ok ? (env.bridgeBuilt ? "Bridge 已就绪" : "⚠ Bridge 未编译，无法委派") : "未安装或没有找到";
  } else if (w !== "deepseek" && w !== "codex") {
    why = env.agents?.[w] ?? "";
    ok = !why;
  } else if (w === "codex") {
    ok = !!env.codex;
    why = ok ? "" : "未安装或没有找到";
  } else {
    ok = !!env.dsh && env.deepseekKey;
    why = !env.dsh ? "未安装或没有找到" : env.deepseekKey ? "" : "缺少 DEEPSEEK_API_KEY";
  }
  const n = act[w] ?? 0;
  if (!ok) return { state: "off", tip: `${who(w).name}：不可用（${why}）` };
  if (n > 0) return { state: "busy", tip: `${who(w).name}：工作中（${n} ${w === "claude" ? "个对话" : "个委派"}）${why ? " · " + why : ""}` };
  return { state: "on", tip: `${who(w).name}：在线，空闲${why ? " · " + why : ""}` };
}

type Selection = { kind: "run"; id: string } | { kind: "new"; projectId: string } | null;

function Sidebar(props: {
  projects: Project[];
  runs: RunMeta[];
  boards: Record<string, Board>;
  activity: Activity;
  quota: Quota;
  auth: AuthInfo | null;
  sel: Selection;
  onSelectRun: (id: string) => void;
  onNewConversation: (projectId: string) => void;
  onNewProject: () => void;
  onSettings: () => void;
  onRename: (p: Project) => void;
  onRemove: (p: Project) => void;
  env: EnvStatus | null;
}) {
  const { env } = props;
  const [renaming, setRenaming] = useState<string | null>(null);
  /** projects whose 已归档 list is open */
  const [showArch, setShowArch] = useState<Record<string, boolean>>({});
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
  const toggle = (id: string) => {
    const next = { ...collapsed, [id]: !collapsed[id] };
    setCollapsed(next);
    try {
      localStorage.setItem("collapsed", JSON.stringify(next));
    } catch {
      /* ignore */
    }
  };
  const conv = (p: Project, r: RunMeta) => {
      const bc = props.boards[p.id]?.conversations[r.id];
      const waiting = r.status === "running" && bc?.status === "waiting";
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
          <span className={"sdot " + (waiting ? "waiting" : r.status)} />
          <span
            className="hist-edit"
            role="button"
            title="重命名这个对话（也可以双击标题）"
            onClick={(e) => {
              e.stopPropagation();
              setRenaming(r.id);
            }}
          >
            ✎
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
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                <path d="M2 3h12v3H2zM3 6v7h10V6" />
                <path d={r.archivedAt ? "M8 11V8M6.5 9.3L8 7.8l1.5 1.5" : "M6.5 8.7h3"} />
              </svg>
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
            <span className="hist-meta">
              {waiting ? (
                <span className="waittext">⏸ 等待「{waitTitle}」</span>
              ) : (
                <>
                  {timeLabel(r.lastAt ?? r.startedAt)} · {r.status === "interrupted" ? "⏸ 已中断" : STATUS_TEXT[r.status]}
                  {runTokens(r) ? ` · ${fmtTokens(runTokens(r))} tokens` : ""}
                  {r.status === "interrupted" && r.sessionId && (
                    <span
                      className="hist-resume"
                      role="button"
                      title="继续上次的任务：从中断的地方接着做"
                      onClick={(e) => {
                        e.stopPropagation();
                        props.onSelectRun(r.id);
                        mao.resumeRun(r.id).catch(() => {});
                      }}
                    >
                      继续
                    </span>
                  )}
                </>
              )}
            </span>
          </span>
        </button>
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
  const matches = useMemo(
    () =>
      props.projects.flatMap((project) => {
        const all = byProject.get(project.id) ?? [];
        const whole = !term || project.name.toLocaleLowerCase().includes(term);
        const runs = whole ? all : all.filter((r) => (r.title ?? "").toLocaleLowerCase().includes(term));
        if (!whole && !runs.length) return [];
        const convs = runs.filter((r) => !r.archivedAt);
        const archived = runs.filter((r) => r.archivedAt).sort((a, b) => b.archivedAt! - a.archivedAt!);
        return [{ project, convs, archived, nRunning: convs.filter((r) => r.status === "running").length }];
      }),
    [byProject, props.projects, term],
  );
  const team = ["claude", ...AGENT_ORDER].map((id) => ({ id, ...presence(id, env, props.activity, props.quota, props.auth ?? undefined) }));
  const busy = team.filter((agent) => agent.state === "busy").length;
  const online = team.filter((agent) => agent.state !== "off").length;
  const selRunId = props.sel?.kind === "run" ? props.sel.id : null;
  const selNewPid = props.sel?.kind === "new" ? props.sel.projectId : null;
  return (
    <aside className="sidebar" aria-label="项目与对话">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <span className="brand-title">{APP_NAME}</span>
      </div>
      <div className="project-search">
        <WorkspaceIcon name="search" size={17} />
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
      <div className="projects-head">
        <span>{term ? "搜索结果" : "项目"}</span>
        <button
          className="new-project"
          onClick={() => {
            setQuery("");
            props.onNewProject();
          }}
        >
          <WorkspaceIcon name="plus" size={15} /> 新项目
        </button>
      </div>
      <div className="history">
        {matches.length === 0 && (
          <div role="status" className="empty-small">
            {term ? "未找到匹配的项目或对话" : "还没有项目"}
          </div>
        )}
        {matches.map(({ project: p, convs, archived, nRunning }) => {
          const isCollapsed = term ? !!foldedResults[p.id] : !!collapsed[p.id];
          const archiveKey = p.id + ":archive";
          const expandedArchive = term ? !foldedResults[archiveKey] : !!showArch[p.id];
          return (
            <div key={p.id} className="proj">
              <div className={"proj-row" + (selNewPid === p.id ? " active" : "")}>
                <button className="proj-main" onClick={() => (term ? toggleResult(p.id) : toggle(p.id))} aria-expanded={!isCollapsed} title={p.folder}>
                  <span className={"caret" + (isCollapsed ? "" : " open")}>
                    <WorkspaceIcon name="right" size={13} />
                  </span>
                  <WorkspaceIcon name="folder" size={16} />
                  <span className="proj-name">{p.name}</span>
                  {nRunning > 0 && (
                    <span className="proj-running" title={`${nRunning} 个对话运行中`}>
                      {nRunning}
                    </span>
                  )}
                </button>
                <span className="proj-actions">
                  <button title="打开项目文件夹" onClick={() => mao.openPath(p.folder)}>
                    <WorkspaceIcon name="folder" size={14} />
                  </button>
                  <button title="重命名" onClick={() => props.onRename(p)}>
                    <WorkspaceIcon name="edit" size={14} />
                  </button>
                  <button title="从列表移除（不删除文件）" onClick={() => props.onRemove(p)}>
                    <WorkspaceIcon name="close" size={14} />
                  </button>
                </span>
                <button className="proj-new" title="新对话" aria-label="新对话" onClick={() => props.onNewConversation(p.id)}>
                  <svg
                    viewBox="0 0 16 16"
                    width="15"
                    height="15"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M9.5 2.5h-6a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-6" />
                    <path d="M12.3 1.9a1.3 1.3 0 0 1 1.8 1.8L8.5 9.3l-2.3.5.5-2.3z" />
                  </svg>
                </button>
              </div>
              {!isCollapsed && (
                <div className="convs">
                  {convs.map((r) => conv(p, r))}
                  {convs.length === 0 && <div className="empty-small">{archived.length ? "对话都已归档" : "还没有对话"}</div>}
                  {archived.length > 0 && (
                    <>
                      <button
                        className="arch-head"
                        onClick={() => (term ? toggleResult(archiveKey) : setShowArch((x) => ({ ...x, [p.id]: !x[p.id] })))}
                        aria-expanded={expandedArchive}
                      >
                        <span className={"caret" + (expandedArchive ? " open" : "")}>▸</span> 已归档（{archived.length}）
                      </button>
                      {expandedArchive && archived.map((r) => conv(p, r))}
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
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
      <div className="sidebar-team">
        <div className="team-label">
          <span>智能体</span>
          <span>{busy ? busy + " 位工作中" : online + " 位在线"}</span>
        </div>
        <div className="presence">
          {team.map(({ id, state, tip }) => (
            <span key={id} className={"pres " + id + " " + state} title={tip} aria-label={tip} style={acc(id)}>
              <Avatar who={id} size={30} />
              {id === "claude" && env && !env.bridgeBuilt ? <i className="bridge-dot" /> : <i className="presence-dot" />}
            </span>
          ))}
        </div>
      </div>
      <button className="side-settings" title="设置（智能体、默认模型、数据目录…）" onClick={props.onSettings}>
        <WorkspaceIcon name="settings" size={18} /> 设置 <WorkspaceIcon name="right" size={14} />
      </button>
    </aside>
  );

}

// ------------------------------------------------------------------ env banner
function EnvBanner({ env, onRefresh, onOpenPaths }: { env: EnvStatus | null; onRefresh: () => void; onOpenPaths: () => void }) {
  const [building, setBuilding] = useState(false);
  const [out, setOut] = useState<string | null>(null);
  const [copied, setCopied] = useState<"" | "busy" | "ok" | "fail">("");
  if (!env) return null;
  const fix = "点下面的「一键安装 / 登录…」：应用会自动安装到自己的文件夹，不用打开终端";
  const problems: ReactNode[] = [];
  if (!env.claude)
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
  if (!env.codex)
    problems.push(
      <li key="x">
        <b>ChatGPT（Codex 命令行）未安装</b>（委派给 ChatGPT 会失败）。{fix}。
      </li>,
    );
  if (!env.dsh)
    problems.push(
      <li key="d">
        <b>DeepSeek Harness 未安装</b>（委派给 DeepSeek 会失败，不用 DeepSeek 可以忽略）。从官网下载安装后点「重新检测」，或在设置里指定程序路径。
      </li>,
    );
  else if (!env.deepseekKey) problems.push(<li key="k">还没有 DeepSeek API Key（委派给 DeepSeek 会失败）。在「设置 → 智能体 → 安装与登录」的 DeepSeek 卡片里填入即可。</li>);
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
        <button className="linkbtn" onClick={onOpenPaths}>
          一键安装 / 登录…
        </button>
        <button className="linkbtn" disabled={copied === "busy"} onClick={copy} title="复制查找过程（PATH、查找过的位置、版本号）到剪贴板，不含任何 Key">
          {copied === "busy" ? "正在收集…" : copied === "ok" ? "✓ 已复制诊断信息" : copied === "fail" ? "复制失败" : "复制诊断信息"}
        </button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ chat
type ChatItem =
  | { type: "user"; ev: RunEvent & { k: "user" }; acked?: boolean }
  | { type: "text"; ev: RunEvent & { k: "text" } }
  | { type: "tools"; items: { ev: RunEvent & { k: "tool" }; result?: RunEvent & { k: "tool_result" } }[] }
  | { type: "delegate"; ev: RunEvent & { k: "delegate" }; result?: RunEvent & { k: "delegate_result" }; last?: WorkerAct; acts: number; detached?: boolean; ended?: string; endedT?: number }
  | { type: "verdict"; ev: RunEvent & { k: "verdict" } }
  | { type: "note"; ev: RunEvent & { k: "note" } }
  | { type: "result"; ev: RunEvent & { k: "result" } }
  | { type: "stderr"; seq: number; lines: string[] }
  | { type: "notice"; ev: RunEvent & { k: "notice" } }
  | { type: "exit"; ev: RunEvent & { k: "exit" }; stderr: string[] };

function buildChat(events: RunEvent[]): ChatItem[] {
  const out: ChatItem[] = [];
  const toolIdx = new Map<string, { ev: any; result?: any }>();
  const delIdx = new Map<string, ChatItem & { type: "delegate" }>();
  const steerIdx = new Map<string, { acked: boolean }>();
  const stderrTail: string[] = [];
  let gotResult = false;
  for (const ev of events) {
    const last = out[out.length - 1];
    switch (ev.k) {
      case "user": {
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
        if(d)d.ev={...d.ev,queued:false,t:ev.t};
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
        const item = { ev };
        toolIdx.set(ev.id, item);
        if (last?.type === "tools") last.items.push(item);
        else out.push({ type: "tools", items: [item] });
        break;
      }
      case "tool_result": {
        const it = toolIdx.get(ev.id);
        if (it) it.result = ev;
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
        gotResult = true;
        out.push({ type: "result", ev });
        break;
      case "notice":
        // it explains why the lead stopped: the raw "exited with code 1" box above it says nothing more
        if (last?.type === "exit") out.pop();
        out.push({ type: "notice", ev });
        break;
      case "stderr":
        stderrTail.push(ev.text);
        if (stderrTail.length > 12) stderrTail.shift();
        if (last?.type === "stderr") last.lines.push(ev.text);
        else out.push({ type: "stderr", seq: ev.seq, lines: [ev.text] });
        break;
      case "exit":
        // delegations still running when claude exited were killed with it
        for (const d of delIdx.values()) if (!d.result && !d.ended) {
          d.ended = ev.redirect ? "已打断" : ev.stopped ? "已停止" : "已中断";
          d.endedT = ev.t;
        }
        if (ev.stopped || (ev.code !== 0 && ev.code !== null) || !gotResult) out.push({ type: "exit", ev, stderr: ev.stopped ? [] : [...stderrTail] });
        delIdx.clear();
        toolIdx.clear();
        stderrTail.length = 0;
        gotResult = false;
        break;
    }
  }
  return out;
}

function stripVerdict(text: string) {
  return text.replace(/^.*审查结论[:：].*$/gm, "").trim();
}

/** A downloaded installer stays recheckable until the user installs or dismisses it. */
function UpdateBanner() {
  const s = useUpdateStatus();
  const [later, setLater] = useState<string>();
  const [ipcError, setIpcError] = useState("");
  if (!s?.version || later === s.version) return null;
  const ready = s.state === "ready";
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
          ? (s.error ? "检查失败，仍可安装 v" : "已下载 v") + s.version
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
      {(ready || manual) && (
        <button className="btn small primary" onClick={() => mao.installUpdate(s.state, s.version)}>
          {ready ? "立即重启" : "前往下载"}
        </button>
      )}
      <button
        className="btn small later"
        title={ready ? "退出时自动安装，也可以从设置中再次检查更新" : "稍后从设置中检查更新"}
        onClick={() => setLater(s.version)}
      >
        稍后
      </button>
    </div>
  );
}

/** Select a workspace before starting a conversation. */
export interface WelcomeProps {
  projects: Project[];
  project: Project | null;
  onPick: (projectId: string) => void;
  onNewProject: () => void;
}

function Welcome({ projects, project, onPick, onNewProject }: WelcomeProps) {
  return (
    <div className="chat empty">
      <div className="welcome-min">
        <img className="mascot" src={BUILTIN_AVATARS.claude} alt="" draggable={false} />
        <h1>{project ? "开始新对话" : projects.length ? "选择一个项目" : "欢迎来到 Claude 的工作室"}</h1>
        <p className="whint">
          {project
            ? "在下方输入任务，或选择其他工作目录"
            : projects.length
              ? "选择工作目录后，就可以和团队一起开始任务"
              : "为第一个项目选择一个文件夹，保存这次工作的文件"}
        </p>
        <div className="wcard">
          {projects.map((p) => (
            <button
              key={p.id}
              className={"wrow" + (project?.id === p.id ? " on" : "")}
              aria-pressed={project?.id === p.id}
              title={p.folder}
              onClick={() => onPick(p.id)}
            >
              <WorkspaceIcon name="folder" size={18} />
              <span className="wname">{p.name}</span>
              <span className="wfolder">{p.folder}</span>
              {project?.id === p.id ? <span className="wcheck">✓</span> : <WorkspaceIcon name="right" size={14} />}
            </button>
          ))}
          <button className="wrow add" onClick={onNewProject}>
            <WorkspaceIcon name="plus" size={18} /> 新项目
          </button>
        </div>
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
      {src ? <img className="att-thumb" src={src} alt={a.name} /> : <span className="att-thumb ph">🖼</span>}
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

/** Attachments of a message; removable chips in the composer when onRemove is given. */
/** Label on a message sent while Claude was working. */
function SteerTag({ mode, acked, live }: { mode: "live" | "queued" | "redirect"; acked: boolean; live: boolean }) {
  const kind = mode === "redirect" ? "打断并改向" : "任务中引导";
  const state = acked ? "已送达" : !live ? "未送达" : mode === "live" ? "等 Claude 做完当前这一步" : mode === "redirect" ? "正在停止当前这一轮" : "排队中，本轮结束后送达";
  return (
    <div className={"steer-tag" + (acked ? " ok" : "")}>
      <span className="steer-kind">{kind}</span>
      <span className="steer-state">{acked ? "✓ " : ""}{state}</span>
    </div>
  );
}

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
              📄 <span className="att-name">{a.name}</span> <span className="att-size">{fmtSize(a.size)}</span>
            </span>
          )}
          {onRemove && (
            <button className="att-x" title="移除" onClick={() => onRemove(a)}>
              ×
            </button>
          )}
        </div>
      ))}
      {big && <Lightbox src={big} onClose={() => setBig(null)} />}
    </div>
  );
}

type EarlierPage = { cursor: number; state: "ready" | "loading" | "failed" };

function ChatView(props: { refreshTail: (stillFollowing: () => boolean) => void; earlier: EarlierPage | null; loadEarlier: (remember: () => void) => void; cards: Card[]; events: RunEvent[]; running: boolean; meta: RunMeta | null; project: Project | null; welcome: Omit<WelcomeProps, "project">; authWait?: (id: string) => boolean; annots?: Annot[]; onAnnotate?: (a: { seq: number; quote: string; note: string }) => void }) {
  const items = useMemo(() => buildChat(props.events), [props.events]);
  const byId = useMemo(() => new Map(props.cards.map((c) => [c.id, c])), [props.cards]);
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [readingHistory, setReadingHistory] = useState(false);
  const follow = (enabled: boolean) => {
    if (stick.current === enabled) return;
    stick.current = enabled;
    setReadingHistory(!enabled);
  };
  const following = () => {
    const selection = window.getSelection();
    return stick.current && !!ref.current && !(selection && !selection.isCollapsed && ref.current.contains(selection.anchorNode));
  };
  // The viewport shrinks when a draft expands, a banner appears or a side pane
  // opens. Only readers already following the tail should move with it.
  useLayoutEffect(() => {
    const chat = ref.current;
    if (!chat) return;
    const observer = new ResizeObserver(() => {
      if (following()) chat.scrollTop = chat.scrollHeight;
    });
    observer.observe(chat);
    return () => observer.disconnect();
  }, [props.meta?.id]);
  const lastSeen = useRef<number | undefined>(undefined);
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
  const remember = () => {
    const el = ref.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    const node = Array.from(el.children).find((c) => c.hasAttribute("data-seq") && c.getBoundingClientRect().bottom >= top);
    anchor.current = { node, top: node?.getBoundingClientRect().top ?? 0, height: el.scrollHeight };
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const saved = anchor.current;
    if (saved) {
      anchor.current = null;
      follow(false);
      // Keep the first visible message in place. A grouped tool row may
      // merge across the boundary, so also support a height-based fallback.
      el.scrollTop += saved.node?.isConnected ? saved.node.getBoundingClientRect().top - saved.top : el.scrollHeight - saved.height;
    } else if (following()) el.scrollTop = el.scrollHeight;
  }, [items]);
  const onScroll = () => {
    const el = ref.current;
    if (el) follow(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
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
      setSelMenu({ x: Math.min(r.left + r.width / 2, window.innerWidth - 160), y: Math.max(r.top - 8, 60), quote: q.slice(0, 2000), seq: Number((host as HTMLElement).dataset.seq), noting: false });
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

  const conversation = (
    <div className="chat" ref={ref} onScroll={onScroll} onMouseUp={onMouseUp}>
      {selMenu && (
        <div className="selmenu" style={{ left: selMenu.x, top: selMenu.y }} onMouseDown={(e) => e.stopPropagation()} onMouseUp={(e) => e.stopPropagation()}>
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
      {props.earlier && (
        <button className="history-older linkbtn" disabled={props.earlier.state === "loading"} onClick={() => props.loadEarlier(remember)}>
          {props.earlier.state === "loading" ? "正在读取…" : props.earlier.state === "failed" ? "读取失败，点此重试" : "加载更早的消息"}
        </button>
      )}
      {items.map((it) => {
        const seq = it.type === "tools" ? it.items[0].ev.seq : it.type === "stderr" ? it.seq : it.ev.seq;
        switch (it.type) {
          case "user":
            return (
              <div key={seq} data-seq={seq} className={"msg user" + (it.ev.steer ? " steer" : "")}>
                <div className="bubble">
                  {it.ev.steer && <SteerTag mode={it.ev.steer} acked={!!it.acked} live={props.running} />}
                  {it.ev.attachments?.length ? <Attachments list={it.ev.attachments} /> : null}
                  {it.ev.text}
                </div>
                <MsgTime t={it.ev.t} />
              </div>
            );
          case "text": {
            const t = stripVerdict(it.ev.text);
            return t ? (
              <div key={seq} data-seq={seq} className={"msg claude" + (it.ev.who ? " lead-" + it.ev.who : "")}>
                <Avatar who={it.ev.who ?? "claude"} size={30} />
                <div className="body">
                  <div className="msg-tools">
                    <b>{who(it.ev.who ?? "claude").name}</b>
                    <MsgTime t={it.ev.t} />
                    <button onClick={() => copyText(t)} title="复制这条回复（Markdown 原文）">
                      复制
                    </button>
                    <button onClick={(e) => copyText((e.currentTarget.closest(".body")?.querySelector(".md") as HTMLElement | null)?.innerText ?? t)} title="复制为纯文本">
                      复制纯文本
                    </button>
                  </div>
                  <Md text={t} />
                </div>
              </div>
            ) : null;
          }
          case "tools":
            return (
              <div key={seq} data-seq={seq} className="tools">
                {it.items.map(({ ev, result }) => (
                  <Fragment key={ev.id}>
                    <div className={"toolline " + (result?.isError ? "err" : "")} title={result?.preview ?? ""}>
                      <span className={"tname" + (ev.name.startsWith("mcp__") ? " collab" : "")}>{TOOL_LABEL[ev.name.replace(/^mcp__[^_]+__/, "")] ?? ev.name.replace(/^mcp__[^_]+__/, "")}</span>
                      <span className="tsum">{ev.summary}</span>
                      {result?.isError && <span className="terr">{denyReason(result.preview)}</span>}
                    </div>
                    {result?.isError && (ev.name === "Bash" || ev.name === "PowerShell") && isDenied(result.preview) && props.meta && (
                      <DenyCard tool={ev.name} cmd={ev.cmd ?? ev.summary} meta={props.meta} project={props.project} running={props.running} />
                    )}
                  </Fragment>
                ))}
              </div>
            );
          case "delegate": {
            const r = it.result;
            const card = byId.get(it.ev.id);
            if (!card) return null;
            const state = taskState(card);
            const label = it.ended ?? (r && !r.ok ? DELEGATE_STATUS[r.status] : undefined) ?? state.label;
            const elapsed = r?.durationSec ?? (it.endedT ? (it.endedT - it.ev.t) / 1000 : undefined);
            return (
              <div key={seq} data-seq={seq} id={"del-" + it.ev.id} className={"delegate " + it.ev.who} data-state={state.tone} style={acc(it.ev.who)}>
                <div className="dhead">
                  <Avatar who={it.ev.who} size={24} />
                  <span className="delegate-name">
                    <b>{who(it.ev.who).name}</b>
                    {it.ev.mode ? <span className="mode">{it.ev.mode}</span> : null}
                  </span>
                  <span className={"pill " + state.tone}>{label}</span>
                  <span className="dmeta">
                    {elapsed !== undefined ? fmtSec(elapsed) : <Ticking since={it.ev.t} />}
                    {r ? ` · ${fmtTokens(r.tokens)} tokens · ${r.files.length} 个文件${r.model ? ` · ${r.model}` : ""}` : ""}
                  </span>
                  {r?.resumed && <span className="mtag resumed" title="续接了本对话中该成员的上一次会话">续接上次</span>}
                </div>
                {card.status === "running" && (
                  <div className="live">
                    {!card.queued && <span className="spinner" />}
                    {it.detached ? <span className="act detached">⏸ 转到后台继续，Claude 正在看你的引导，决定继续等还是取消</span> : null}
                    {it.ev.queued ? <span className="act">等待依赖任务或空闲成员</span> : props.authWait?.(it.ev.who) && !it.last ? (
                      <span className="act error">⏸ 等待 {who(it.ev.who).name} 登录，登录后自动继续</span>

                    ) : it.last ? (
                      <span className={"act " + it.last.kind}>
                        {ACT_ICON[it.last.kind]} {it.last.text}
                      </span>
                    ) : (
                      <span className="act">启动中…</span>
                    )}
                  </div>
                )}
                {r && !r.ok && r.error && <div className="card-error">{r.error}</div>}
                <details>
                  <summary>{it.ev.task.split("\n")[0].slice(0, 160)}</summary>
                  <pre className="task">{it.ev.task}</pre>
                  {r?.answer && (
                    <>
                      <div className="sublabel">{who(it.ev.who).name} 的回复</div>
                      <Md text={r.answer} />
                    </>
                  )}
                </details>
              </div>
            );
          }
          case "note":
            return (
              <div key={seq} data-seq={seq} className={"note-line " + it.ev.kind + (it.ev.mine ? " mine" : "")}>
                <span className="nl-head">
                  {it.ev.kind === "decision" ? "⚖ 优先级决定" : "✉ 留言"} · {it.ev.mine ? "本对话发出" : `来自「${it.ev.fromTitle}」`}
                </span>
                <span className="nl-text">{it.ev.text}</span>
              </div>
            );
          case "verdict":
            return (
              <div key={seq} data-seq={seq} className={"verdict-line " + (it.ev.pass ? "pass" : "fail")}>
                {it.ev.id && <span title={it.ev.id}>{it.ev.id.slice(0, 7)} · </span>}
                {it.ev.pass ? "✓ 审查通过" : "✗ 需返工"}
                {it.ev.text ? ` — ${it.ev.text}` : ""}
              </div>
            );
          case "result":
            return (
              <div key={seq} data-seq={seq} className={"resultbar " + (it.ev.ok ? "ok" : "bad")}>
                {it.ev.ok ? "本轮完成" : "本轮出错"} · 用时 {fmtSec(it.ev.durationSec ?? 0)} · {it.ev.turns ?? 0} 轮{it.ev.tokens ? ` · ${who(it.ev.who ?? "claude").name} ${fmtTokens(it.ev.tokens)} tokens` : ""}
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
              <details key={seq} data-seq={seq} className="stderr">
                <summary>诊断输出（{it.lines.length}）</summary>
                <pre>{it.lines.join("\n")}</pre>
              </details>
            );
          case "exit":
            return (
              <div key={seq} data-seq={seq} className="exitbox">
                <div className={"resultbar " + (it.ev.redirect ? "steer" : "bad")}>
                  {it.ev.redirect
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
          <div className="waiting-lead" title="委派结果返回后组长将继续处理">⏳ 组长在等成员完成委派</div>
        ) : (
          <div className="typing" title="组长正在思考或执行操作（消耗 token）">
            <span />
            <span />
            <span />
          </div>
        ))}
      {!props.running && props.meta.status === "interrupted" && <ResumeBar meta={props.meta} />}
    </div>
  );
  return (
    <>
      {conversation}
      {readingHistory && (
        <button
          className="jump-latest"
          onClick={() => {
            const chat = ref.current;
            if (!chat) return;
            follow(true);
            chat.scrollTop = chat.scrollHeight;
          }}
        >
          <WorkspaceIcon name="down" size={15} /> 回到最新
        </button>
      )}
    </>
  );
}

/** An interrupted conversation (app quit / crash / restart): continue from where it stopped. */
function ResumeBar({ meta }: { meta: RunMeta }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  return (
    <div className="resumebar">
      <span>⏸ 这个对话上次在中途被中断了（应用被关闭、崩溃或电脑重启）。</span>
      <button
        className="btn small primary"
        disabled={busy || !meta.sessionId}
        title={meta.sessionId ? "让 Claude 先检查中断时做到哪了（被打断的委派、改了一半的文件），再从断点继续" : "这个对话还没有可继续的会话，请直接重新描述任务"}
        onClick={async () => {
          setBusy(true);
          setErr("");
          try {
            await mao.resumeRun(meta.id);
          } catch (e) {
            setErr(cleanError(e));
          }
          setBusy(false);
        }}
      >
        {busy ? "正在继续…" : "继续上次的任务"}
      </button>
      {err && <span className="small bad-text">{err}</span>}
    </div>
  );
}

// ------------------------------------------------------------------ 分工面板
function resetLabel(ms: number) {
  if (!ms) return "";
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  const hm = d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return sameDay ? `今天 ${hm}` : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** "周 14% · 5 小时 88%" with reset times in the tooltip. */
export function QuotaLine({ q, compact }: { q?: SubQuota; compact?: boolean }) {
  if (!q || (!q.weekly && !q.short)) return <span className="quota muted">额度：订阅（暂无数据）</span>;
  const cls = (p?: number) => (p === undefined ? "" : p >= 90 ? "hot" : p >= 70 ? "warm" : "");
  const tip = [
    q.weekly ? `每周额度已用 ${q.weekly.usedPercent}%${q.weekly.resetsAt ? `，${resetLabel(q.weekly.resetsAt)} 重置` : ""}` : "",
    q.short ? `${q.shortLabel}额度已用 ${q.short.usedPercent}%${q.short.resetsAt ? `，${resetLabel(q.short.resetsAt)} 重置` : ""}` : "",
    q.plan ? `套餐：${q.plan}` : "",
    `更新于 ${resetLabel(q.at)}`,
  ]
    .filter(Boolean)
    .join("\n");
  return (
    <span className="quota" title={tip}>
      {q.weekly && (
        <span className={"qpart " + cls(q.weekly.usedPercent)}>
          周 <b>{q.weekly.usedPercent}%</b>
        </span>
      )}
      {q.short && (
        <span className={"qpart " + cls(q.short.usedPercent)}>
          {compact ? q.shortLabel.replace(" 小时", "h") : q.shortLabel} <b>{q.short.usedPercent}%</b>
        </span>
      )}
      {!compact && q.weekly && q.weekly.resetsAt > 0 && <span className="qreset">周额度 {resetLabel(q.weekly.resetsAt)} 重置</span>}
    </span>
  );
}

export function DeepseekBalance({ q }: { q?: Quota["deepseek"] }) {
  if (!q) return <span className="quota muted">余额：未读取</span>;
  if (q.error && !q.balances.length) return <span className="quota muted" title={q.error}>余额读取失败</span>;
  return (
    <span className="quota" title={`DeepSeek 账户余额（官方 /user/balance），更新于 ${resetLabel(q.at)}${q.error ? `\n上次刷新失败：${q.error}` : ""}`}>
      余额 <b>{q.balances.map((b) => `${b.total} ${b.currency}`).join(" / ") || "—"}</b>
    </span>
  );
}

function CardView({ c, now, quota, convRunning, authWait }: { c: Card; now: number; quota: Quota; convRunning: boolean; authWait?: boolean }) {
  const state = taskState(c);
  const elapsed = c.durationSec ?? ((c.endedAt ?? now) - c.startedAt) / 1000;
  const [showFiles, setShowFiles] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const last = c.activity[c.activity.length - 1];
  const tokens = c.tokens ?? c.liveTokens;
  return (
    <div id={"card-" + c.id} className={"card " + c.who + (c.status === "running" ? " working" : "") + (c.parentId ? " fix" : "")}>
      <div className="card-head">
        <Avatar who={c.who} size={40} />
        <div className="card-title">
          <b>{c.label}</b>
          <span className="card-role">{c.mode === "discuss" ? "副组长 · 讨论" : (WHO_SHORT[c.who] ?? "组员")}</span>
        </div>
        <span className={"pill " + state.tone}>{state.label}</span>
        {c.model && <span className="mtag" title="使用的模型">{c.model}</span>}
        {c.resumed && <span className="mtag resumed" title="续接了本对话中该成员的上一次会话">续接上次</span>}
      </div>
      <div className="card-task" title={c.task}>
        {c.task.replace(/\s+/g, " ").slice(0, 160)}
      </div>
      <div className="stats">
        <div>
          <span>耗时</span>
          <b>{fmtSec(elapsed)}</b>
        </div>
        <div>
          <span>Tokens{c.tokens === undefined && c.liveTokens !== undefined ? "（进行中）" : ""}</span>
          <b>{fmtTokens(tokens)}</b>
        </div>
        <div>
          <span>改动文件</span>
          <b>{c.status === "running" ? "—" : c.files.length}</b>
        </div>
      </div>
      <div className="quota-row">{c.who === "deepseek" ? <DeepseekBalance q={quota.deepseek} /> : who(c.who).textOnly ? <span className="quota muted">API 文本型：结果由 Claude 落地</span> : null}</div>
      {c.status === "running" && (
        <div className="live">
          <span className="spinner" />
          <span className={"act " + (authWait ? "error" : (last?.kind ?? ""))}>{c.queued?"等待依赖任务或空闲成员":authWait ? "⏸ 等待登录，登录后自动继续" : last ? `${ACT_ICON[last.kind]} ${last.text}` : "启动中…"}</span>
        </div>
      )}
      {c.error && <div className="card-error">{c.error}</div>}

      <div className="card-links">
        {c.activity.length > 0 && (
          <button className="linkbtn" onClick={() => setShowLog(!showLog)}>
            {showLog ? "收起过程" : `过程（${c.activity.length}）`}
          </button>
        )}
        {c.files.length > 0 && (
          <button className="linkbtn" onClick={() => setShowFiles(!showFiles)}>
            {showFiles ? "收起文件" : `文件（${c.files.length}）`}
          </button>
        )}
        <button className="linkbtn" onClick={() => jump(c.id)}>
          在对话中定位
        </button>
      </div>
      {showLog && (
        <ul className="actlog">
          {c.activity.slice(-60).map((a, i) => (
            <li key={i} className={a.kind}>
              <span className="at">{fmtSec((a.t - c.startedAt) / 1000)}</span> {ACT_ICON[a.kind]} {a.text}
            </li>
          ))}
        </ul>
      )}
      {showFiles && (
        <ul className="files">
          {c.files.map((f) => (
            <li key={f} className={f[0] === "+" ? "add" : f[0] === "-" ? "del" : "mod"}>
              {f}
            </li>
          ))}
        </ul>
      )}
      {c.verification && <div className={"verdict "+(c.verification.passed?"pass":"fail")}><b>{c.verification.command}</b> {c.verification.summary}</div>}
      <div className={"verdict " + (c.verdict ? (c.verdict.pass ? "pass" : "fail") : c.status === "running" ? "wait" : "pending")}>
        <span className="vlabel">组长审查</span>
        <span>
          {c.expired?"未批准，已丢弃":c.approved===false?"已拒绝":c.reviewId?"等待批准":c.verdict
            ? (c.verdict.pass ? "✓ 通过" : "✗ 需返工") + (c.verdict.text ? ` — ${c.verdict.text}` : "")
            : c.status === "running"
              ? "等待结果"
              : convRunning
                ? "审查中…"
                : "未单独给出结论（见总结）"}
        </span>
      </div>
    </div>
  );
}

const jump = (id: string) => {
  const message = document.getElementById("del-" + id);
  if (!message) return;
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  message.scrollIntoView({ behavior: reduced ? "instant" : "smooth", block: "center" });
  message.classList.add("flash");
  setTimeout(() => message.classList.remove("flash"), 1400);
};

/** 项目 > 对话 > Claude > 委派（修复嵌套在原委派下）; other running conversations as sibling branches. */
function DispatchTree(props: { project: Project | null; meta: RunMeta; cards: Card[]; running: boolean; board?: Board; runs: RunMeta[]; onOpenRun: (id: string) => void; now: number; lead?: string; events: RunEvent[] }) {
  // the conversation's first instruction (its title may have been renamed)
  const firstAsk = useMemo(() => {
    const u = props.events.find((e) => e.k === "user" && !e.steer);
    return (u && u.k === "user" ? u.text.replace(/\s+/g, " ").trim() : "") || props.meta.title;
  }, [props.events, props.meta.title]);
  const { meta, cards } = props;
  const roots = cards.filter((c) => !c.parentId);
  const children = new Map<string, Card[]>();
  for (const c of cards)
    if (c.parentId) {
      if (!children.has(c.parentId)) children.set(c.parentId, []);
      children.get(c.parentId)!.push(c);
    }
  const node = (c: Card, depth: number): ReactNode => (
    <li key={c.id}>
      <button className={"tnode " + taskState(c).tone} onClick={() => jump(c.id)} title={c.task.slice(0, 300)}>
        <Avatar who={c.who} size={18} />
        <span className="tlabel">{c.label}</span>
        {c.model && <span className="tmodel">{c.model}</span>}
        <span className={"tdot " + taskState(c).tone} title={taskState(c).label} />
        {c.status === "cancelled" && <span className="tcancel">已取消</span>}
        {c.detached && c.status === "running" && <span className="tcancel">后台</span>}
        <span className="tmeta">{fmtSec(c.durationSec ?? ((c.endedAt ?? props.now) - c.startedAt) / 1000)}</span>
        {c.verdict && <span className={"tverdict " + (c.verdict.pass ? "pass" : "fail")}>{c.verdict.pass ? "✓" : "✗"}</span>}
      </button>
      {children.has(c.id) && <ul>{children.get(c.id)!.map((k) => node(k, depth + 1))}</ul>}
    </li>
  );
  const others = props.runs.filter((r) => r.projectId && r.projectId === meta.projectId && r.id !== meta.id && r.status === "running");
  return (
    <div className="tree">
      <ul>
        <li>
          <span className="tnode proj" title={props.project?.folder}>
            📁 <span className="tlabel">{props.project?.name ?? "（无项目）"}</span>
          </span>
          <ul>
            <li>
              <span className="tnode conv current">
                💬 <span className="tlabel" title={firstAsk}>{firstAsk}</span>
                <span className={"tdot " + (props.running ? "running" : meta.status === "done" ? "done" : "failed")} />
              </span>
              <ul>
                <li>
                  <span className="tnode lead">
                    <Avatar who={props.lead ?? "claude"} size={18} />
                    <span className="tlabel">{props.lead && props.lead !== "claude" ? who(props.lead).name : "Claude"} 组长</span>
                    <span className="tmeta">{roots.length ? `${cards.length} 次委派` : "无委派"}</span>
                  </span>
                  {roots.length > 0 && <ul>{roots.map((c) => node(c, 0))}</ul>}
                </li>
              </ul>
            </li>
            {others.map((r) => {
              const bc = props.board?.conversations[r.id];
              return (
                <li key={r.id}>
                  <button className="tnode conv" onClick={() => props.onOpenRun(r.id)} title={bc?.planStep ?? ""}>
                    💬 <span className="tlabel">{r.title}</span>
                    <span className={"tdot " + (bc?.status === "waiting" ? "waiting" : "running")} />
                    <span className="tmeta">{bc?.status === "waiting" ? "等待中" : (bc?.planStep ?? "运行中").slice(0, 24)}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </li>
      </ul>
    </div>
  );
}

/** Other conversations of the project, their claims, notes and priority decisions. */
function ProjectFeed({ meta, board, runs }: { meta: RunMeta; board?: Board; runs: RunMeta[] }) {
  if (!board) return null;
  const convs = Object.entries(board.conversations);
  const active = convs.filter(([id, c]) => id !== meta.id && (c.status === "running" || c.status === "waiting"));
  const mine = board.conversations[meta.id];
  const notes = board.notes.slice(-12).reverse();
  const full = (id: string) => (id === "all" ? "所有对话" : (board.conversations[id]?.title ?? runs.find((r) => r.id === id)?.title ?? id));
  const title = (id: string) => {
    const t = full(id);
    return t.length > 14 ? t.slice(0, 14) + "…" : t;
  };
  if (!active.length && !notes.length && !mine?.claims.length) return null;
  return (
    <div className="feed">
      <div className="feed-head">项目动态</div>
      {mine && mine.claims.length > 0 && (
        <div className="feed-item">
          <span className="fi-label">本对话占用</span>
          <span className="claims">{mine.claims.map((c) => c.path).join(", ")}</span>
        </div>
      )}
      {mine?.status === "waiting" && mine.waitingFor && (
        <div className="feed-item waiting">⏸ 正在等待「{title(mine.waitingFor.conversationId)}」释放 {mine.waitingFor.paths.join(", ")}</div>
      )}
      {active.map(([id, c]) => (
        <div key={id} className="feed-item">
          <span className={"sdot " + (c.status === "waiting" ? "waiting" : "running")} />
          <div className="fi-body">
            <b>{c.title}</b>
            <span className="muted small">{c.status === "waiting" ? `等待「${title(c.waitingFor?.conversationId ?? "")}」` : c.planStep}</span>
            {c.claims.length > 0 && <span className="claims">占用：{c.claims.map((x) => x.path).join(", ")}</span>}
          </div>
        </div>
      ))}
      {notes.map((n) => (
        <div key={n.id} className={"feed-note " + n.kind}>
          {n.kind === "decision" ? "⚖ Claude 判定" : "✉ 留言"}（{title(n.from)} → {title(n.to)}）：{n.text}
        </div>
      ))}
    </div>
  );
}

/** Select a group here. Edit presets in 设置 → 工作组. */
const WorkGroupCard = memo(function WorkGroupCard({
  project,
  meta,
  agents,
  running,
  presets,
  onManage,
}: {
  project: Project;
  meta: RunMeta | null;
  agents: AgentDef[];
  running: boolean;
  presets: GroupPresets | null;
  onManage: () => void;
}) {
  const groups = allGroups(presets, agents);
  const curId = (meta ? meta.options?.groupId : newGroupId(presets)) || DEFAULT_GROUP_ID;
  const cur = groups.find((group) => group.id === curId) ?? groups[0];
  const [expanded, setExpanded] = useState(false);
  const members = expanded ? cur.members : cur.members.slice(0, 3);
  const [err, setErr] = useState("");
  const pick = async (id: string) => {
    setErr("");
    try {
      if (meta) await mao.setRunOptions(meta.id, { ...DEFAULT_OPTS, ...meta.options, groupId: id });
      setExpanded(false);
      await mao.setDefaultGroup(id); // new conversations start with the one picked last
    } catch (e) {
      setErr(cleanError(e));
    }
  };
  const nameOf = (id: string) => (id === "claude" ? "Claude" : (agents.find((a) => a.id === id)?.name ?? id));
  return (
    <div className="card wgcard">
      <div className="wg-head">
        <b>{running && meta?.turnLead && meta.turnLead !== cur.lead ? "下一轮" : "工作组"}</b>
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
          <Avatar who={cur.lead} size={22} />
          <span className="wg-name" title={nameOf(cur.lead)}>
            {nameOf(cur.lead)}
          </span>
          <span className="tag role r-lead">组长</span>
        </span>
        {members.map((m) => (
          <span key={m.id} className="wg-m" title={m.id === cur.deputy ? "副组长：组长分工前和它讨论" : "组员：按各自擅长接组长派的活"}>
            <Avatar who={m.id} size={22} />
            <span className="wg-name" title={nameOf(m.id)}>
              {nameOf(m.id)}
            </span>
            {m.id === cur.deputy ? <span className="tag deputy role r-deputy">副组长</span> : <span className="tag role r-member">组员</span>}
          </span>
        ))}
      </div>
      {cur.members.length > 3 && (
        <button className="linkbtn wg-more" aria-expanded={expanded} aria-controls="workgroup-members" onClick={() => setExpanded((value) => !value)}>
          <WorkspaceIcon name="right" size={14} /> {expanded ? "收起成员" : "显示全部 " + (cur.members.length + 1) + " 位成员"}
        </button>
      )}
      {(project.allowRules?.length ?? 0) > 0 && (
        <details className="wg-rules">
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
      {meta && running && (
        <div className="muted small">
          {meta.turnLead && meta.turnLead !== cur.lead ? `本轮由 ${nameOf(meta.turnLead)} 带队，下一轮切换为 ${nameOf(cur.lead)}` : "工作组变更从下一轮生效"}
        </div>
      )}
      {err && <div className="small bad-text">{err}</div>}
    </div>
  );
});

const taskFilters = [
  ["running", "运行中"],
  ["waiting", "排队"],
  ["review", "待合并"],
  ["failed", "未通过"],
  ["cancelled", "已取消"],
] as const;
type TaskFilter = (typeof taskFilters)[number][0];

const TaskView = memo(function TaskView({ cards, runId, running, partial }: { partial: boolean; cards: Card[]; runId: string; running: boolean }) {
  const [cancelling, setCancelling] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<TaskFilter | null>(null);
  const { index, counts, rows } = useMemo(() => {
    const index = new Map<string, number>();
    const counts = { running: 0, waiting: 0, review: 0, failed: 0, cancelled: 0, done: 0 };
    const rows = cards.map((card, i) => {
      index.set(card.id, i + 1);
      const state = taskState(card);
      const category = state.tone === "waiting" && card.reviewId ? "review" : state.tone;
      counts[category]++;
      return { card, state, category };
    });
    return { index, counts, rows };
  }, [cards]);
  const active = filter && counts[filter] ? filter : null;
  useEffect(() => {
    if (filter && !active) setFilter(null);
  }, [filter, active]);
  const cancel = async (id: string) => {
    setError("");
    setCancelling((prev) => [...prev, id]);
    try {
      await mao.cancelTask(runId, id);
    } catch (e) {
      setError(cleanError(e));
      setCancelling((prev) => prev.filter((x) => x !== id));
    }
  };
  const completed = counts.done;
  if (!cards.length)
    return <div className="empty-small pad">{partial ? "已加载的消息中没有委派任务" : running ? "组长正在处理，尚未分派任务" : "本次对话没有委派任务"}</div>;
  return (
    <section className="card task-list">
      <div className="ov-head">
        <b>任务进度</b>
        <span>
          {completed} / {cards.length} 已完成
        </span>
      </div>
      <div className="task-meter" role="progressbar" aria-label="已完成任务" aria-valuenow={completed} aria-valuemin={0} aria-valuemax={cards.length}>
        <div style={{ width: (completed / cards.length) * 100 + "%" }} />
      </div>
      {completed !== cards.length && (
        <div className="task-summary" role="group" aria-label="按状态筛选任务">
          {taskFilters.map(
            ([key, label]) =>
              counts[key] > 0 && (
                <button
                  key={key}
                  className={key}
                  title={active === key ? "显示全部任务" : "只看" + label + "的任务"}
                  aria-pressed={active === key}
                  onClick={() => setFilter(active === key ? null : key)}
                >
                  {counts[key]} {label}
                </button>
              ),
          )}
          {active && (
            <button className="reset-filter" onClick={() => setFilter(null)}>
              全部
            </button>
          )}
        </div>
      )}
      {error && (
        <div role="alert" className="card-error">
          {error}
        </div>
      )}
      {rows.map(({ card: c, state, category }, i) => {
        if (active && category !== active) return null;
        const blocked = c.dependsOn?.filter((id) => {
          const dep = cards[(index.get(id) ?? 0) - 1];
          return !dep || dep.status !== "done" || dep.reviewId || dep.approved === false || dep.expired;
        });
        const status = c.queued && blocked?.length ? "等待 " + blocked.map((id) => "#" + (index.get(id) ?? id)).join(" · ") : state.label;
        return (
          <div key={c.id} className="task-row" data-state={state.tone}>
            <button
              className="task-jump"
              title={c.task + " · " + c.id + (c.verification ? "\n" + c.verification.command + " · " + c.verification.summary : "")}
              onClick={() => jump(c.id)}
            >
              <Avatar who={c.who} size={26} />
              <span>
                <b>
                  #{i + 1} {c.task.split("\n")[0]}
                </b>
                <small>
                  {who(c.who).name} · <em className={state.tone}>{status}</em>
                  {c.verification &&
                    (c.verification.passed
                      ? " · " + (c.verification.command === "隔离副本预检" ? "预检通过" : "验证通过")
                      : state.tone === "waiting"
                        ? " · 检查异常"
                        : "")}
                  {c.durationSec !== undefined ? " · " + fmtSec(c.durationSec) : ""}
                </small>
              </span>
            </button>
            {running && c.status === "running" && /^d[a-f0-9]{16}$/.test(c.id) && (
              <button className="task-cancel" title="取消这一项并阻止依赖任务启动" disabled={cancelling.includes(c.id)} onClick={() => cancel(c.id)}>
                {cancelling.includes(c.id) ? "取消中" : "取消"}
              </button>
            )}
          </div>
        );
      })}
    </section>
  );
});

function Panel(props: {
  visible: boolean;
  partial: boolean;
  cards: Card[];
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
}) {
  const now = useNow(props.running && props.visible);
  const cards = props.cards;
  const lead = useMemo(() => deriveLead(props.events), [props.events]);
  const [view, setView] = useState<"cards" | "tree" | "tasks">(() => {
    try {
      const view = sessionStorage.getItem("panelView");
      return view === "tree" || view === "cards" ? view : "tasks";
    } catch {
      return "tasks";
    }
  });
  const setV = (v: "cards" | "tree" | "tasks") => {
    setView(v);
    try {
      sessionStorage.setItem("panelView", v);
    } catch {
      /* ignore */
    }
  };
  const m = props.meta;
  const elapsed = m ? ((m.endedAt ?? now) - m.startedAt) / 1000 : 0;
  type Part = {
    n: number;
    tok: number;
    sec: number;
    running: number;
    queued: number;
    review: number;
    cancelled: number;
    failed: number;
    pass: number;
    fail: number;
  };
  const blank = (): Part => ({ n: 0, tok: 0, sec: 0, running: 0, queued: 0, review: 0, cancelled: 0, failed: 0, pass: 0, fail: 0 });
  const parts: Record<string, Part> = {};
  for (const c of cards) {
    const p = (parts[c.who] ??= blank());
    p.n++;
    p.tok += c.tokens ?? c.liveTokens ?? 0;
    p.sec += c.durationSec ?? ((c.endedAt ?? now) - c.startedAt) / 1000;
    if (c.queued) p.queued++;
    else if (c.reviewId) p.review++;
    else if (c.status === "running") p.running++;
    if (taskState(c).tone === "failed") p.failed++;
    if (c.status === "cancelled") p.cancelled++;
    if (c.verdict?.pass) p.pass++;
    if (c.verdict && !c.verdict.pass) p.fail++;
  }
  const passed = Object.values(parts).reduce((a, p) => a + p.pass, 0);
  const rework = Object.values(parts).reduce((a, p) => a + p.fail, 0);
  const grp = m && props.project ? resolveGroup(props.presets, m.options?.groupId, props.agents) : null;
  const roleOf = (w: string) => (grp?.deputy === w ? "副组长" : "组员");
  // the lead of this conversation's work group (Claude, or Codex / Gemini)
  const leadId = m?.turnLead ?? grp?.lead ?? "claude";
  // Meta contains cumulative completed usage in both roles. Adding the current
  // lead to all worker cards again loses prior leads and double-counts promoted workers.
  const leadTokens = props.partial
    ? props.events.reduce((n, e) => n + (e.k === "result" && (e.who ?? "claude") === leadId ? (e.tokens ?? 0) : 0), 0)
    : Math.max(0, (m?.tokens?.[leadId] ?? 0) - (parts[leadId]?.tok ?? 0));
  const panelBody = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (panelBody.current) panelBody.current.scrollTop = 0;
  }, [m?.id, view]);
  const totalTokens = m?.tokens
    ? Object.values(m.tokens).reduce((n, v) => n + v, 0) + cards.reduce((n, c) => n + (c.status === "running" ? (c.liveTokens ?? 0) : 0), 0)
    : Object.values(parts).reduce((n, p) => n + p.tok, 0);
  return (
    <aside className="panel" aria-label="分工面板">
      <div className="panel-head">
        <h3>分工面板</h3>
        {m && (
          <div className="viewtoggle" role="group" aria-label="分工视图">
            {(
              [
                ["tasks", "任务"],
                ["cards", "卡片"],
                ["tree", "树状图"],
              ] as const
            ).map(([id, label]) => (
              <button key={id} className={view === id ? "on" : ""} onClick={() => setV(id)} aria-label={label} aria-pressed={view === id}>
                {label}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="panel-body" ref={panelBody}>
        {props.project && (
          <WorkGroupCard
            key={m?.id ?? props.project.id}
            project={props.project}
            meta={m}
            agents={props.agents}
            running={props.running}
            presets={props.presets}
            onManage={props.onManageGroups}
          />
        )}
        {!m ? (
          <div className="empty-small pad">开始对话后，这里会显示每个子任务由谁负责、实时进度和组长的审查结论。</div>
        ) : (
          <>
            {props.partial && <div className="history-scope">任务和成员明细仅统计已加载的消息。总用量和总耗时涵盖整个对话。</div>}
            {view === "tasks" ? (
              <TaskView partial={props.partial} key={m.id} runId={m.id} cards={cards} running={props.running} />
            ) : view === "tree" ? (
              <DispatchTree
                lead={leadId}
                events={props.events}
                project={props.project}
                meta={m}
                cards={cards}
                running={props.running}
                board={props.board}
                runs={props.runs}
                onOpenRun={props.onOpenRun}
                now={now}
              />
            ) : (
              <>
                {cards.length === 0 && <div className="empty-small pad">{props.running ? "组长正在规划，暂未委派任务" : "这个对话没有委派。"}</div>}
                {cards.map((c) => (
                  <CardView
                    key={c.id}
                    c={c}
                    now={now}
                    quota={props.quota}
                    convRunning={props.running}
                    authWait={!!props.auth?.[c.who] && props.auth[c.who].state !== "ok"}
                  />
                ))}
              </>
            )}
            <div className={"card overview" + (props.running ? " working" : "")}>
              <div className="ov-head">
                <b>对话概览</b>
                <span className={"pill " + (props.running ? "running" : m.status === "done" ? "done" : "failed")}>
                  {props.running ? "进行中" : STATUS_TEXT[m.status]}
                </span>
              </div>
              <div className="stats">
                <div>
                  <span>总耗时</span>
                  <b>{fmtSec(elapsed)}</b>
                </div>
                <div>
                  <span>总用量</span>
                  <b title="组长和各成员在这个对话里用的 tokens（Claude 含缓存读取，每轮结束后更新）">{totalTokens ? fmtTokens(totalTokens) : "—"}</b>
                </div>
                <div>
                  <span>审查</span>
                  <b>
                    {passed}✓{rework ? ` ${rework}✗` : ""}
                  </b>
                </div>
              </div>
              {(m.sessionResumed ?? 0) > 0 && (
                <div
                  className="ov-saved"
                  title="成员接着自己在这个对话里的上一次会话做，不用重新读项目。续接时之前的上下文大多走缓存（便宜），省多少取决于原本要重新读多少文件"
                >
                  <span>续接会话</span>
                  <b>{m.sessionResumed} 次</b>
                </div>
              )}
              <div className="parts">
                <div className={"part " + leadId + (props.running ? " busy" : "")} style={acc(leadId)}>
                  <Avatar who={leadId} size={34} />
                  <div className="part-main">
                    <div className="part-top">
                      <b>{shortName(leadId)}</b>
                      <span className="card-role">组长</span>
                      {props.running && leadWaiting(props.events) ? (
                        <span className="pill waiting" title="只在等委派结果，没有在思考：不消耗组长 token">
                          等待中
                        </span>
                      ) : (
                        <span
                          className={"pill " + (props.running ? "running" : m.status === "done" ? "done" : "failed")}
                          title={props.running ? "正在思考或执行操作：消耗组长 token" : undefined}
                        >
                          {props.running ? "工作中" : STATUS_TEXT[m.status]}
                        </span>
                      )}
                    </div>
                    <div className="part-stats">
                      {leadTokens ? `${fmtTokens(leadTokens)} tokens` : "— tokens"} · 工具 {lead.tools} 次 · 审查 {passed}✓{rework ? ` ${rework}✗` : ""}
                    </div>
                  </div>
                </div>
                {Object.keys(parts)
                  // same order as the work group (drag-reordered there → here too)
                  .sort((a, b) => {
                    const r = (w: string) => {
                      const i = grp?.members.findIndex((x) => x.id === w) ?? -1;
                      return i < 0 ? 999 : i;
                    };
                    return r(a) - r(b);
                  })
                  .map((w) => {
                    const p = parts[w];
                    const st = p.running ? "running" : p.queued || p.review ? "waiting" : p.failed ? "failed" : p.cancelled ? "cancelled" : "done";
                    return (
                      <div key={w} className={"part " + w + (p.running ? " busy" : "")} style={acc(w)}>
                        <Avatar who={w} size={34} />
                        <div className="part-main">
                          <div className="part-top">
                            <b>{shortName(w)}</b>
                            <span className="card-role">{roleOf(w)}</span>
                            <span className={"pill " + st}>
                              {st === "running"
                                ? "进行中"
                                : st === "waiting"
                                  ? p.review
                                    ? "待合并"
                                    : "排队中"
                                  : st === "done"
                                    ? "完成"
                                    : st === "cancelled"
                                      ? p.cancelled === p.n
                                        ? "已取消"
                                        : "部分取消"
                                      : p.failed === p.n
                                        ? "未通过"
                                        : "部分未通过"}
                            </span>
                          </div>
                          <div className="part-stats">
                            委派 {p.n} 次{p.failed ? `（未通过 ${p.failed}）` : ""}
                            {p.cancelled ? `（取消 ${p.cancelled}）` : ""} · {p.tok ? fmtTokens(p.tok) : "—"} tokens · {fmtSec(p.sec)}
                            {p.pass || p.fail ? ` · 审查 ${p.pass}✓${p.fail ? ` ${p.fail}✗` : ""}` : ""}
                          </div>
                          {w === "deepseek" ? <DeepseekBalance q={props.quota.deepseek} /> : null}
                        </div>
                      </div>
                    );
                  })}
              </div>
            </div>
            <ProjectFeed meta={m} board={props.board} runs={props.runs} />
          </>
        )}
      </div>
    </aside>
  );
}

// ------------------------------------------------------------------ options
const CLAUDE_MODELS = ["opus", "sonnet", "fable", "haiku"];
const CLAUDE_MODEL_TEXT: Record<string, string> = { opus: "Opus", sonnet: "Sonnet", fable: "Fable", haiku: "Haiku" };
const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

function loadOpts(): RunOptions {
  try {
    return savedModelOptions(JSON.parse(localStorage.getItem("runOptions") ?? "{}"));
  } catch {
    return DEFAULT_OPTS;
  }
}

/** Composer permission and model choices. Narrow layouts show only their icons. */
function OptionsChips({
  opts,
  setOpts,
  models,
  midway,
  agents,
  group,
  settings,
}: {
  settings: Partial<Settings>;
  opts: RunOptions;
  setOpts: (o: RunOptions) => void;
  models: CodexModel[];
  midway?: boolean;
  agents: AgentDef[];
  group: WorkGroup;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<null | string>(null);
  const [lists, setLists] = useState<Record<string, string[]>>({});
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
  const memberIds = [group.lead, ...group.members.map((m) => m.id)].filter(
    (x, i, l) => l.indexOf(x) === i && (x === "claude" || agents.some((a) => a.id === x && a.enabled)),
  );
  const other = (id: string) => agents.find((a) => a.id === id);
  useEffect(() => {
    if (!open?.startsWith("agent:")) return;
    const id = open.slice(6);
    if (id === "claude" || id === "codex" || lists[id] || !modelChoice(id, opts, settings, other(id)).modelOk) return;
    mao.agentModels(id).then(
      (r) => setLists((x) => ({ ...x, [id]: r.models })),
      () => setLists((x) => ({ ...x, [id]: [] })),
    );
  }, [open]);
  const choice = (id: string) => modelChoice(id, opts, settings, other(id));
  const agentName = (id: string) => (id === "claude" ? "Claude" : id === "codex" ? "ChatGPT" : (other(id)?.name ?? id));
  const modelName = (id: string, value: string) => {
    if (!value) return "由工具决定";
    if (id === "claude") return CLAUDE_MODEL_TEXT[value] ?? value;
    if (id === "codex") return models.find((m) => m.slug === value)?.name ?? value;
    return value;
  };
  const effortName = (value: string) => (value === "off" ? "关闭思考" : (EFFORT_TEXT[value] ?? (value || "由工具决定")));
  const describe = (id: string) => {
    const v = choice(id);
    const parts = [v.modelOk ? modelName(id, v.model) : "", v.effortOk ? effortName(v.effort) : ""];
    return parts.filter(Boolean).join(" · ") || "由工具决定";
  };
  const agentShort = (id: string) => (choice(id).custom ? describe(id) : agentName(id));
  const agentChip = (id: string) => {
    const custom = choice(id).custom;
    const label = agentName(id) + (id === group.lead ? "（组长）" : "") + " · " + (custom ? "" : "默认 · ") + describe(id);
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
    const source = id === "claude" ? CLAUDE_MODELS : id === "codex" ? models.map((m) => m.slug) : lists[id];
    const list = [...new Set([...(source ?? []), v.defaultModel, v.customModel].filter(Boolean))];
    const supported =
      id === "claude"
        ? CLAUDE_EFFORTS
        : id === "codex"
          ? (models.find((m) => m.slug === v.model)?.efforts ?? ["low", "medium", "high", "xhigh"])
          : a?.builtin === "deepseek"
            ? ["off", "low", "medium", "high"]
            : a && isAgy(a)
              ? ["low", "medium", "high", "xhigh"]
              : ["low", "medium", "high"];
    const efforts = [...new Set([...supported, v.customEffort].filter(Boolean))];
    return (
      <div className="pop-group">
        <div className="model-head">
          <span className="pop-title">
            {agentName(id)}
            {group.lead === id ? "（组长）" : ""}
          </span>
          {(v.modelOk || v.effortOk) && (
            <button
              className="model-default"
              type="button"
              aria-pressed={!v.custom}
              title="同时使用设置中的模型和强度，今后跟随设置变化"
              onClick={() => setOpts(setModelChoice(opts, id))}
            >
              {!v.custom && <span aria-hidden>✓ </span>}默认
            </button>
          )}
        </div>
        <label className="sel">
          模型
          <select
            value={v.customModel}
            disabled={!v.modelOk}
            title={v.modelOk ? modelName(id, v.model) : "参数模板中没有 {model}"}
            onChange={(e) => setOpts(setModelChoice(opts, id, { model: e.target.value, ...(id === "codex" ? { effort: "" } : {}) }))}
          >
            <option value="">{v.modelOk ? "默认（" + modelName(id, v.defaultModel) + "）" : "不支持"}</option>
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
          <select
            value={v.customEffort}
            disabled={!v.effortOk}
            title={v.effortOk ? effortName(v.effort) : "参数模板中没有 {effort}"}
            onChange={(e) => setOpts(setModelChoice(opts, id, { effort: e.target.value }))}
          >
            <option value="">{v.effortOk ? "默认（" + effortName(v.defaultEffort) + "）" : "不支持"}</option>
            {efforts.map((x) => (
              <option key={x} value={x}>
                {effortName(x)}
              </option>
            ))}
          </select>
        </label>
        <div className="muted small">
          {!v.modelOk && !v.effortOk
            ? "该智能体的命令行模板不支持切换模型和强度。"
            : v.custom
              ? "点「默认」让模型和强度都跟随设置。"
              : "模型和强度跟随「设置 → 模型与调度」。"}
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
      <Icon name={perm === "full" ? "warn" : perm === "auto" ? "bolt" : perm === "plan" ? "plan" : "shield"} />
      {wide && <span className="ichip-label">{PERM_INFO[perm].name}</span>}
    </button>
  );
  const permPop = (
    <div className="pop-group perm-pop">
      <div className="pop-title">权限{midway ? "（这个对话）" : "（这个项目的新对话）"}</div>
      {PERMISSIONS.map((p) => (
        <button key={p} className={"perm-opt" + (p === perm ? " on" : "") + (p === "full" ? " danger" : "")} onClick={() => pickPerm(p)}>
          <b>
            {p === "full" ? "⚠ " : ""}
            {PERM_INFO[p].name}
          </b>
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
const PERM_INFO: Record<Permission, { name: string; tip: string }> = {
  whitelist: { name: "白名单", tip: "只自动运行少数安全命令（npm、node、git status…）；别的命令会在对话里问你「允许一次 / 本项目总是允许」" },
  auto: { name: "自动", tip: "Claude Code 的自动模式：普通命令经安全检查后直接运行，明显有风险的仍会被拒绝并问你" },
  plan: { name: "计划", tip: "只读取和分析、给出计划，不改任何文件（ChatGPT 只读）；确认后再切到别的模式执行" },
  full: { name: "完全权限", tip: "和 Claude 桌面版的最高权限一样：任何命令都直接运行（docker、ssh、launchctl…），ChatGPT 不再有沙箱" },
};
const FULL_CONFIRM =
  "切换到「完全权限」？\n\n" +
  "Claude 将可以不经询问运行任何命令（和 Claude 桌面版的最高权限一样），用的是你这台电脑上的账号：可以删除或改动任何文件、使用 SSH 密钥、运行 docker / launchctl、推送代码等。ChatGPT 的委派也不再有沙箱，Gemini（Antigravity）也能运行命令。\n\n" +
  "只在你信任这个任务时使用。它只对你选择的对话生效（中途切换从下一条消息开始），随时可以点「⚠ 完全权限」改回白名单。";
const isAgy = (a: AgentDef) => a.builtin === "gemini" || /(^|[\\/])agy(\.exe)?$/i.test(a.cli?.exe ?? "");
const LOGOS: Record<string, string> = { claude: logoClaude, codex: logoOpenAI, gemini: logoGemini, deepseek: logoDeepseek };
/** Official logo of the agent's provider; the avatar for agents without one. */
function AgentLogo({ id, a }: { id: string; a?: AgentDef }) {
  const k = id === "claude" || id === "codex" ? id : a?.builtin === "deepseek" ? "deepseek" : a && isAgy(a) ? "gemini" : "";
  return k ? <img className="chip-logo" src={LOGOS[k]} alt="" /> : <Avatar who={id} size={18} />;
}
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
        <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <path d="M8 3v10M3 8h10" />
        </svg>
      </button>
      {open && (
        <div className="menu-pop">
          <button onClick={() => pick(props.onFiles)} title={`复制一份到应用的附件文件夹（也可以直接 ${MOD}+V 粘贴或拖进输入框）`}>
            <span className="mi">📎</span>
            <span>
              添加文件<small>复制一份交给 Claude，图片 ≤20 MB，文件 ≤50 MB</small>
            </span>
          </button>
          <button onClick={() => pick(() => props.onPaths("dir"))}>
            <span className="mi">📁</span>
            <span>
              添加文件夹路径<small>不复制，各位智能体原地访问（默认只读）</small>
            </span>
          </button>
          <button onClick={() => pick(() => props.onPaths("file"))}>
            <span className="mi">📄</span>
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
              <span className="mi">⌨</span>
              <span>
                输入或粘贴路径<small>例如 D:\资料\需求文档</small>
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Paths handed to the agents in place: 📁 path [只读 / 可修改] ×. */
function GrantChips({ list, onChange }: { list: PathGrant[]; onChange: (l: PathGrant[]) => void }) {
  if (!list.length) return null;
  const short = (p: string) => (p.length > 46 ? "…" + p.slice(-44) : p);
  return (
    <div className="grants">
      {list.map((g) => (
        <span key={g.path} className={"grant" + (g.write ? " w" : "")}>
          <span className="gpath" title={`${g.path}\n所有智能体都能${g.write ? "读取和修改" : "读取（不能修改）"}；这个对话里一直有效`}>
            {g.kind === "dir" ? "📁" : "📄"} {short(g.path)}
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
          <button className="gx" title="移除（智能体不再能访问）" onClick={() => onChange(list.filter((x) => x.path !== g.path))}>
            ×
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
  const refreshing = useRef<symbol | null>(null);
  // Captured keys keep asynchronous attachments and send completions in the originating conversation.
  type Draft = {
    text: string;
    files: Attachment[];
    paths: PathGrant[];
    height?: number;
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
  const [error, setError] = useState<string | null>(null);
  const busy = !!current.sending || !!current.staging;
  const navigation = useRef(0);
  const [opts, setOptsState] = useState<RunOptions>(loadOpts);
  const [modelSettings, setModelSettings] = useState<Partial<Settings>>({});
  const [models, setModels] = useState<CodexModel[]>([]);
  const [modal, setModal] = useState<ReactNode>(null);
  const [activity, setActivity] = useState<Activity>({ claude: 0, codex: 0, deepseek: 0 });
  const [quota, setQuota] = useState<Quota>({});
  const [auth, setAuth] = useState<AuthInfo | null>(null);
  const [agents, setAgents] = useState<AgentDef[]>([]);
  const [regVer, setRegVer] = useState(0);
  const [showSettings, setShowSettings] = useState<boolean | "groups">(false);
  const [presets, setPresets] = useState<GroupPresets | null>(null);
  // Collapsible side columns (remembered); on a narrow window the right panel starts hidden and opens on demand.
  const remembered = (k: string) => {
    try {
      return localStorage.getItem(k) !== "0";
    } catch {
      return true;
    }
  };
  const [leftOpen, setLeftOpen] = useState(() => remembered("leftOpen"));
  const [rightOpen, setRightOpen] = useState(() => remembered("rightOpen"));
  const [narrow, setNarrow] = useState(() => window.innerWidth < NARROW_PX);
  const [rightPeek, setRightPeek] = useState(false);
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
    if (narrow) return setRightPeek((o) => !o);
    setRightOpen((o) => {
      keep("rightOpen", !o);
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
  const loadAgents = async (list?: AgentDef[]) => {
    const l = list ?? (await mao.listAgents());
    setRegistry(l, await mao.agentAvatars(), BUILTIN_AVATARS);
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
      localStorage.setItem("runOptions", JSON.stringify({ version: 2, overrides: keep }));
    } catch {
      /* ignore */
    }
  };
  const refreshEnv = () => mao.status().then(setEnv);

  useEffect(() => {
    refreshEnv();
    mao.listRuns().then(setRuns);
    mao.codexModels().then(setModels);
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
      mao.onAuth(setAuth),
      mao.onEnvChanged(refreshEnv),
      mao.onActivity(setActivity),
      mao.onQuota(setQuota),
      mao.onGroupPresets(setPresets),
      mao.onRunsChanged(setRuns),
      mao.onProjectsChanged(setProjects),
      mao.onBoardChanged((pid, b) => setBoards((bs) => ({ ...bs, [pid]: b }))),
      mao.onEvent((id, ev) => {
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
      if (request === navigation.current && refreshing.current === token && page?.olderCursor !== undefined && stillFollowing()) showTail(page);
    } catch {
      // A failed background refresh leaves the complete live view in place.
    } finally {
      if (refreshing.current === token) refreshing.current = null;
    }
  };
  const selectRun = async (id: string) => {
    refreshing.current = null;
    const request = ++navigation.current;
    if (selRef.current !== id) setEvents([]);
    setEarlier(null);
    setSel({ kind: "run", id });
    selRef.current = id;
    setError(null);
    try {
      const r = await mao.getRun(id);
      if (request !== navigation.current) return;
      if (!r) throw new Error("对话已不存在");
      showTail(r);
    } catch (e) {
      if (request === navigation.current) setError("读取对话记录失败，重新选择该对话可重试。" + cleanError(e));
    }
  };
  const loadEarlier = async (remember: () => void) => {
    if (!selected || !earlier || earlier.state === "loading") return;
    const request = navigation.current;
    refreshing.current = null;
    setEarlier({ ...earlier, state: "loading" });
    try {
      const page = await mao.getRun(selected, earlier.cursor);
      if (request !== navigation.current) return;
      if (!page) throw new Error("对话已不存在");
      remember();
      setEvents((live) => {
        // Pending delegations can be present on both sides of the cursor.
        const all = new Map(page.events.map((e) => [e.seq, e]));
        for (const e of live) all.set(e.seq, e);
        return [...all.values()].sort((a, b) => a.seq - b.seq);
      });
      setEarlier(page.olderCursor === undefined ? null : { cursor: page.olderCursor, state: "ready" });
    } catch {
      if (request === navigation.current) setEarlier({ ...earlier, state: "failed" });
    }
  };
  const newConversation = (projectId: string) => {
    navigation.current++;
    setEarlier(null);
    setSel({ kind: "new", projectId });
    selRef.current = null;
    setEvents([]);
    setError(null);
  };

  const openNewProject = () =>
    setModal(
      <NewProjectModal
        onClose={() => setModal(null)}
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
  const showRight = !!(project || meta) && (narrow ? rightPeek : rightOpen);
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
  const liveLead = (meta?.turnLead ?? resolveGroup(presets, meta?.options?.groupId, agents).lead) === "claude";
  const delivery = current.delivery === "redirect" ? "redirect" : !liveLead || current.delivery === "queue" ? "queue" : "steer";
  const send = async () => {
    // queued 局部标注 go first, as quotes, so the lead knows which part each comment is about
    const pending = meta ? annots.filter((a) => a.runId === meta.id && !a.sent) : [];
    const quoted = pending.length
      ? `[对你回复的局部标注]\n${pending.map((a, i) => `${i + 1}. 「${a.quote.replace(/\s+/g, " ").slice(0, 600)}」${a.note ? `\n   → ${a.note}` : ""}`).join("\n")}\n\n`
      : "";
    const text = (quoted + draft.trim()).trim();
    if ((!text && !att.length) || busy) return;
    setError(null);
    const origin = navigation.current;
    editDraft((d) => ({ ...d, sending: true, sendError: undefined }));
    try {
      if (running && meta) {
        await mao.steerRun(meta.id, text, att, delivery);
      } else if (!isNew) {
        await mao.sendMessage(meta!.id, text, att);
      } else if (isNew) {
        if (!project) throw new Error("请先在左侧选择或新建一个项目");
        const m = await mao.startRun(
          text,
          project.id,
          { ...opts, paths: current.paths, permission: project.permission ?? "whitelist", groupId: newGroupId(presets) },
          att,
        );

        // An accepted message is independent of the subsequent history read.
        if (origin === navigation.current) void selectRun(m.id);
      }
      editDraft((d) => ({
        text: d.text === draft ? "" : d.text,
        files: d.files.filter((x) => !att.includes(x)),
        paths: d.paths === current.paths ? [] : d.paths,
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
          }
        }}
      >
        <p>
          要把项目「<b>{p.name}</b>」从列表里移除吗？
        </p>
        <p className="safe">✓ 不会删除磁盘上的任何文件：项目文件夹 {p.folder} 原样保留，对话记录也仍保存在 logs\runs\ 里。</p>
      </ConfirmModal>,
    );

  const leadNow = project ? (() => {
    const l = resolveGroup(presets, (meta ? meta.options?.groupId : newGroupId(presets)) || undefined, agents).lead;
    return l === "claude" ? " Claude " : ` ${agents.find((a) => a.id === l)?.name ?? l}（组长）`;
  })() : " Claude ";
  const placeholder = !project
    ? "先在上面选一个项目，或新建一个"
    : isNew
      ? "描述你的任务，例如：用 TypeScript 写一个命令行待办事项工具，支持 add/list/done，并配上单元测试"
      : running
        ? delivery === "queue"
          ? `本轮结束后交给${leadNow}处理`
          : delivery === "redirect"
            ? "发送后立即停止本轮，按新要求继续"
            : "补充需求，Claude 做完当前这一步后接收"
        : `继续对${leadNow}说（会接着这个对话的上下文）`;

  // Draft text, selection and height change on every keystroke. Reuse the
  // surrounding panes until their own inputs change, including avatar updates.
  const cards = useMemo(() => deriveCards(events), [events, regVer]);
  const chat = useMemo(
    () => (
      <ChatView
        key={navigation.current}
        refreshTail={refreshTail}
        earlier={earlier}
        loadEarlier={loadEarlier}
        cards={cards}
        events={events}
        running={running}
        meta={meta}
        project={project}
        annots={meta ? annots.filter((a) => a.runId === meta.id) : []}
        onAnnotate={meta ? (a) => setAnnots((l) => [...l, { ...a, id: Math.random().toString(36).slice(2), runId: meta.id }]) : undefined}
        welcome={{ projects, onPick: newConversation, onNewProject: openNewProject }}
        authWait={(id) => !!auth?.[id] && auth[id].state !== "ok" && auth[id].state !== "missing" && auth[id].state !== "signed_out"}
      />
    ),
    [earlier, cards, events, running, meta, project, annots, projects, auth],
  );
  const panel = useMemo(
    () => (
      <Panel
        visible={showRight && !showSettings}
        partial={!!earlier}
        cards={cards}
        meta={meta}
        project={project}
        events={events}
        running={running}
        board={board}
        runs={runs}
        quota={quota}
        auth={auth}
        agents={agents}
        presets={presets}
        onManageGroups={() => setShowSettings("groups")}
        onOpenRun={selectRun}
      />
    ),
    [showRight, showSettings, earlier, cards, meta, project, events, running, board, runs, quota, auth, agents, presets],
  );
  const sidebar = useMemo(
    () => (
      <Sidebar
        projects={projects}
        runs={runs}
        boards={boards}
        activity={activity}
        quota={quota}
        auth={auth}
        sel={sel}
        onSelectRun={selectRun}
        onNewConversation={newConversation}
        onNewProject={openNewProject}
        onRename={(p) => setModal(<RenameModal project={p} onClose={() => setModal(null)} />)}
        onSettings={() => setShowSettings(true)}
        onRemove={removeProject}
        env={env}
      />
    ),
    [projects, runs, boards, activity, quota, auth, sel, env, projectId, regVer],
  );

  const workspace = (
    <div inert={!!showSettings} className={"app" + (leftOpen ? "" : " left-closed") + (showRight ? "" : " right-closed")}>
      {sidebar}
      <main className="center">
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
                <WorkspaceIcon name="folder" /> <span>打开目录</span>
              </button>
              <button className="top-action" onClick={() => mao.openRunLogs(meta.id)} title="运行记录" aria-label="运行记录">
                <WorkspaceIcon name="log" /> <span>运行记录</span>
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
          onOpenPaths={() => {
            setShowSettings(true);
            setTimeout(() => document.getElementById("agent-setup")?.scrollIntoView({ behavior: "smooth", block: "start" }), 250);
          }}
        />
        <AuthBanner auth={auth} />
        <UpdateBanner />
        <div className="chat-frame">{chat}</div>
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
                ⚠ {error || current.sendError || current.attachmentError}
              </div>
            )}
            {!!current.staging && (
              <div role="status" className="attachment-progress">
                正在准备附件，可以继续编辑…
              </div>
            )}
            {othersRunning.length > 0 && !running && (
              <div className="composer-warn">
                ⚠ 这个项目里还有 {othersRunning.length} 个对话正在运行（{othersRunning.map((r) => `「${r.title}」`).join("、")}），它们和这里共用同一个文件夹。
                Claude 会先查看项目看板、占用要改的文件；如果和别的对话冲突，由 Claude 判断优先级（排队、先做别的或协商），决定会显示在右侧「项目动态」里。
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
                        ×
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
                settings={modelSettings}
                opts={shownOpts}
                setOpts={changeOpts}
                models={models}
                midway={!isNew}
                agents={agents}
                group={resolveGroup(presets, (meta ? meta.options?.groupId : newGroupId(presets)) || undefined, agents)}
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
                  onClick={() => send()}
                  disabled={(!draft.trim() && !att.length && !hasAnnots) || busy}
                >
                  {delivery === "redirect" ? "打断并发送" : delivery === "queue" ? "排队发送" : "发送"} <WorkspaceIcon name="send" size={15} />
                </button>
                <button className="btn danger stop-action" onClick={() => meta && mao.stopRun(meta.id)} title="停止本轮全部任务" aria-label="停止本轮全部任务">
                  <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">
                    <rect x="3" y="3" width="10" height="10" rx="2" />
                  </svg>
                </button>
              </>
            ) : (
              <button className="btn primary send-action" onClick={() => send()} disabled={(!draft.trim() && !att.length && !hasAnnots) || busy}>
                {current.staging ? "准备中…" : current.sending ? "启动中…" : isNew ? "开始" : "继续"} <WorkspaceIcon name="send" size={15} />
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
    <>
      {workspace}
      {showSettings && (
        <SettingsPage
          agents={agents}
          quota={quota}
          presets={presets}
          focus={showSettings === "groups" ? "groups" : undefined}
          onClose={() => {
            setShowSettings(false);
            requestAnimationFrame(() => {
              const selector = showSettings === "groups" ? ".wg-head .linkbtn" : ".side-settings";
              document.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true });
            });
            mao.getSettings().then(setModelSettings);
          }}
        />
      )}
    </>
  );

}

export default function App() {
  return (
    <ErrorBoundary>
      <AppInner />
    </ErrorBoundary>
  );
}
