// Installation and login controls shared by the agent cards and browser.
import { useContext, useEffect, useState } from "react";
import { ModelCatalogs } from "./modelCatalogs";
import type { LoginId, MaoApi, SetupInfo, SetupTool } from "../../shared/types";
import { cleanError } from "./display";
import { WorkspaceIcon } from "./WorkspaceIcon";
import { Help } from "./Help";

const mao = (window as unknown as { mao: MaoApi }).mao;
const META: Record<SetupTool["id"], { name: string; desc: string; keyUrl?: string; download?: string }> = {
  claude: { name: "Claude Code", desc: "组长：规划、委派、审查。需要 Claude 账号登录。" },
  codex: { name: "ChatGPT（Codex）", desc: "实现与重构，运行 OpenAI 的 Codex 命令行。需要 ChatGPT / OpenAI 账号登录。" },
  dsh: {
    name: "DeepSeek Harness",
    desc: "DeepSeek 的任务由这个程序执行。它和内置接口用同一个 API Key。",
    keyUrl: "https://platform.deepseek.com/api_keys",
    download: "https://deepseek.com/harness/en/",
  },
  browser: { name: "浏览器", desc: "让 Claude 操作网页（打开、点击、填表、读内容、截图）。默认开启，「计划」权限下不可用。" },
  gemini: { name: "Gemini（Antigravity）", desc: "长上下文通读、审查、方案讨论（内置）。用 Antigravity CLI 和 Google AI Pro / Ultra 订阅额度，Google 账号登录，不需要 API Key。" },
};

export type Phase = { label: string; cls: "off" | "busy" | "warn" | "ok" };
const ownChrome = (t: SetupTool) => t.id === "browser" && t.chrome?.mode === "own";
export function phase(t: SetupTool, jobs: SetupInfo["jobs"]): Phase {
  const isAgy = t.id === "gemini";
  const job = jobs[isAgy ? "agy" : t.id];
  if (ownChrome(t)) return t.chrome!.host || t.chrome!.extension ? { label: "就绪", cls: "ok" } : { label: "未连接", cls: "warn" };
  if (t.id === "dsh" && !t.inUse) return keyPhase(t); // works through its API
  if (job?.running) return { label: "安装中", cls: "busy" };
  if (!t.path && job?.ok === false) return { label: "安装失败", cls: "warn" };
  if (!t.path) return { label: "未安装", cls: "off" };
  if (t.id === "browser") return { label: "就绪", cls: "ok" };
  if (isAgy) {
    if (t.agy?.loggedIn) return { label: "就绪", cls: "ok" };
    if (t.agy?.loggingIn) return { label: "登录中", cls: "busy" };
    // not checked: agy is not run in the background (Windows default), 重新检测 checks
    if (t.agy && t.agy.loggedIn === undefined) return { label: "未检测", cls: "off" };
    return { label: "未登录", cls: "warn" };
  }
  if (t.id === "claude" || t.id === "codex") {
    const s = t.auth?.state;
    if (s === "ok" || s === undefined) return { label: "就绪", cls: "ok" };
    if (s === "logging_in" || s === "needed" || s === "simulated") return { label: "登录中", cls: "busy" };
    return { label: "未登录", cls: "warn" };
  }
  return keyPhase(t);
}
const keyPhase = (t: SetupTool): Phase => (t.key?.stored || t.key?.env ? { label: "就绪", cls: "ok" } : { label: "缺少 Key", cls: "warn" });

/** Only the saved flag reaches the renderer. Never put stored keys in component state. */
export function KeyBox({ name, stored, fromEnv, keyUrl, onSave }: {
  name: string;
  stored: boolean;
  fromEnv?: boolean;
  keyUrl?: string;
  onSave: (key: string) => Promise<unknown>;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const close = () => {
    setEditing(false);
    setValue("");
    setError("");
  };
  const save = async (key: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await onSave(key);
      close();
    } catch (e) {
      setError(cleanError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="agent-line">
      <span className="agent-label"><WorkspaceIcon name="key" />API Key</span>
      <div className="sc-key">
        {editing ? (
          <div className="row">
            <input autoFocus type="password" aria-label={name + " API Key"} disabled={busy} autoComplete="off" spellCheck={false}
              placeholder={stored ? "输入新的 API Key" : "粘贴 API Key"} value={value} onChange={e => setValue(e.target.value)}
              onKeyDown={e => {
                if (e.nativeEvent.isComposing || busy) return;
                if (e.key === "Enter" && value.trim()) save(value.trim());
                if (e.key === "Escape") { e.stopPropagation(); close(); }
              }} />
            <button className="btn small primary" disabled={busy || !value.trim()} onClick={() => save(value.trim())}>保存</button>
            <button className="btn small" disabled={busy} onClick={close}>取消</button>
            {keyUrl && <button className="linkbtn" onClick={() => mao.openExternal(keyUrl)}>获取 Key ↗</button>}
          </div>
        ) : (
          <div className="agent-connection">
            <span>{stored ? "••••  ••••  ·  已加密保存" : fromEnv ? "使用环境变量 DEEPSEEK_API_KEY" : "未设置"}</span>
            <div className="row">
              {keyUrl && !stored && <button className="linkbtn" onClick={() => mao.openExternal(keyUrl)}>获取 Key ↗</button>}
              <button className="btn small" disabled={busy} onClick={() => setEditing(true)}>{stored ? "更换 Key" : "设置 Key"}</button>
              {stored && <button className="btn small" disabled={busy} onClick={() => {
                if (confirm(`清除应用中保存的 ${name} API Key？${fromEnv ? "清除后将使用环境变量中的 Key。" : ""}`)) save("");
              }}>清除</button>}
            </div>
          </div>
        )}
        {error && <div role="alert" className="small bad-text">{error}</div>}
      </div>
    </div>
  );
}

/** Browser card, installed: show a window or run in the background. */
function BrowserOpts() {
  const [headless, setHeadless] = useState<boolean | null>(null);
  useEffect(() => {
    mao.getSettings().then((s) => setHeadless(!!s.browserHeadless));
  }, []);
  if (headless === null) return null;
  return (
    <div className="row sc-actions">
      <label className="check">
        <input
          type="checkbox"
          checked={headless}
          onChange={(e) => {
            setHeadless(e.target.checked);
            mao.saveSettings({ browserHeadless: e.target.checked });
          }}
        />{" "}
        后台运行（不显示浏览器窗口；需要你登录网站时请关掉）
      </label>
    </div>
  );
}

/** Browser: the user's own Chrome (Claude in Chrome) or the app's own browser. */
function BrowserModeSwitch({ t, onRecheck }: { t: SetupTool; onRecheck: () => void }) {
  const [conn, setConn] = useState("");
  const c = t.chrome;
  if (!c) return null;
  const pick = async (m: "own" | "isolated") => {
    await mao.saveSettings({ browserMode: m });
    onRecheck();
  };
  const ready = c.host || c.extension;
  return (
    <div className="bmode">
      <div className="row">
      <div className="seg small" role="radiogroup" aria-label="用哪个浏览器">
        <button role="radio" aria-checked={c.mode === "own"} className={c.mode === "own" ? "on" : ""} onClick={() => pick("own")}>
          我的 Chrome{ready ? "（推荐）" : ""}
        </button>
        <button role="radio" aria-checked={c.mode === "isolated"} className={c.mode === "isolated" ? "on" : ""} onClick={() => pick("isolated")}>
          独立浏览器
        </button>
      </div>
      <Help wide>
        <p>我的 Chrome：Claude 直接在你已经打开的 Chrome 里操作，用你准备好的窗口和标签页，沿用你的登录状态（和 Claude 桌面版的 Claude in Chrome 一样）。只有 Claude 当组长时可用；ChatGPT / Gemini 当组长时用独立浏览器。</p>
        <p>首次连接时，选择「我的 Chrome」，在 Chrome 里安装「Claude」扩展并登录，再让作为组长的 Claude 打开一个网页。</p>
        <p>独立浏览器：应用自己的 Chromium，不碰你的 Chrome，登录状态单独保存，需要先一键安装。</p>
      </Help>
      </div>
      {c.mode === "own" ? (
        <>
          <div className="small">
            <span className={ready ? "ok-text" : "bad-text"}>
              {c.host ? "这台电脑上已经设置过 Claude in Chrome" : c.extension ? "已安装 Claude 扩展，首次使用时自动完成连接" : "还没找到 Claude in Chrome"}
            </span>
            {conn && <span className="muted"> · {conn}</span>}
          </div>
          <div className="row sc-actions">
            {!ready && (
              <button className="btn small primary" onClick={() => mao.openExternal("https://claude.ai/chrome")}>
                安装 Claude 扩展 ↗
              </button>
            )}
            <button
              className="btn small"
              disabled={conn === "检测中…"}
              onClick={async () => {
                setConn("检测中…");
                const n = await mao.chromeCheck().catch(() => null);
                setConn(n === null ? "没检测出来：请确认 Chrome 开着、Claude 扩展已登录" : n > 0 ? `已连接 ${n} 个 Chrome` : "Chrome 没有连上：打开 Chrome，确认 Claude 扩展已开启并登录同一个 Claude 账号");
              }}
            >
              检测连接
            </button>
            <button className="btn small" onClick={onRecheck}>
              重新检测
            </button>
          </div>
        </>
      ) : (
        null
      )}
    </div>
  );
}

export function SetupControls({ t, jobs, onRecheck }: { t: SetupTool; jobs: SetupInfo["jobs"]; onRecheck: () => void }) {
  // Gemini (built in): Antigravity CLI's program, install job and Google sign-in.
  const isAgy = t.id === "gemini";
  const tool = isAgy ? "agy" : t.id;
  const job = jobs[tool];
  const m = META[t.id];
  const ph = phase(t, jobs);
  const { refresh, entries } = useContext(ModelCatalogs);
  const [updating, setUpdating] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const act = async (f: () => Promise<unknown>) => {
    setErr(null);
    try {
      await f();
    } catch (e) {
      setErr(cleanError(e));
    }
  };
  const installable = t.id !== "dsh";
  const login = t.id === "claude" || t.id === "codex";
  const authState = t.auth?.state;
  const program = isAgy ? "Antigravity CLI" : t.id === "codex" ? "Codex CLI" : m.name;
  // A Claude Code found on this computer is not ours to change: offer the app's own, newer copy instead.
  const ownCopy = !t.managed && t.id === "claude" && !!t.update;
  const updateButton = (t.managed || ownCopy) && !t.agy?.loggingIn && authState !== "logging_in" && (
    <button className="btn small" type="button" disabled={updating || entries[t.id]?.loading}
      title={ownCopy ? "下载最新的 Claude Code 装进应用自己的工具文件夹，以后优先用它（不改 PATH，你原来的那份不动），保留账号和设置"
        : "更新工作室内安装的 " + program + "，保留账号和设置，然后重新读取模型"}
      onClick={() => act(async () => {
        setUpdating(true);
        try {
          if (await mao.installTool(tool)) {
            onRecheck();
            refresh(t.id, true);
          }
        } finally { setUpdating(false); }
      })}>{updating ? "更新中…" : ownCopy ? "装最新版到应用里" : "更新 " + program}</button>
  );
  return (
    <>
      {t.id === "browser" && <BrowserModeSwitch t={t} onRecheck={onRecheck} />}
      {!ownChrome(t) && (t.id !== "dsh" || t.inUse) && (
        <div className="agent-line">
          <span className="agent-label">
            <WorkspaceIcon name="terminal" />
            {login || isAgy ? (t.path ? "账号登录" : "安装程序") : "运行程序"}
            <Help>{m.desc}</Help>
          </span>
          <div className="agent-connection">
            <span className="sc-path" title={[t.managed ? "由应用安装" : "", t.path].filter(Boolean).join(" · ")}>
              {t.id === "browser" ? "Chromium" : program}
              {t.version && <span className="sc-version">v{t.version.replace(/^(?:codex-cli )?v?/i, "")}</span>}
            </span>
            {job?.running ? (
              <div className="sc-job">
                <div className="small">{job.step}</div>
                <div className="sc-bar">
                  <i style={job.percent !== undefined ? { width: `${job.percent}%` } : undefined} className={job.percent === undefined ? "indet" : ""} />
                </div>
                <div className="row">
                  <button className="btn small" onClick={() => mao.cancelInstall(tool)}>
                    取消
                  </button>
                  <button className="linkbtn" onClick={() => setShowLog((x) => !x)}>
                    {showLog ? "收起日志" : "查看日志"}
                  </button>
                </div>
              </div>
            ) : !t.path ? (
              <div className="row sc-actions">
                {installable ? (
                  <button className="btn small primary" onClick={() => act(() => mao.installTool(tool))}>
                    一键安装
                  </button>
                ) : (
                  <button className="btn small primary" onClick={() => mao.openExternal(m.download!)}>
                    去下载 DeepSeek Harness ↗
                  </button>
                )}
                <button className="btn small" onClick={onRecheck}>
                  重新检测
                </button>
              </div>
            ) : t.id === "browser" ? (
              <BrowserOpts />
            ) : isAgy ? (
              <div className="row sc-actions">
                {updateButton}
                {!t.agy?.loggedIn ? (
                  <>
                    <button className="btn small primary" onClick={() => act(() => mao.agyLogin())}>
                      {t.agy?.loggingIn ? "重新打开登录窗口" : "登录"}
                    </button>
                    <span className="small muted">
                      {t.agy && t.agy.loggedIn === undefined && !t.agy.loggingIn
                        ? "没有自动检测登录状态。点「重新检测」查一次；已经登录过就不用再登录"
                        : t.agy?.loggingIn
                        ? "在弹出的终端窗口里回车选 Google OAuth，浏览器登录后把网页给的授权码粘贴回终端"
                        : "会打开一个终端窗口：选 Google OAuth → 浏览器登录 → 把授权码粘贴回终端"}
                    </span>
                  </>
                ) : (
                  <button className="btn small" onClick={() => act(() => mao.agyLogin())} title="在终端里查看额度（/usage）、换账号或修改设置">
                    打开 Antigravity 终端
                  </button>
                )}
                {!t.managed && (
                  <button className="btn small" onClick={() => act(() => mao.installTool("agy"))} title="下载一份 Antigravity CLI 装进应用自己的工具文件夹，以后优先用它（不改 PATH，你原来的那份不动）">
                    装到应用里
                  </button>
                )}
                <button className="btn small" onClick={onRecheck}>
                  重新检测
                </button>
              </div>
            ) : login ? (
              <div className="row sc-actions">
                {updateButton}
                {authState === "logging_in" || authState === "needed" || authState === "simulated" ? (
                  <>
                    <span className="small muted">已打开浏览器，请在网页里完成登录</span>
                    <button className="btn small" onClick={() => mao.authAction(t.id, "reopen")}>
                      重新打开登录页
                    </button>
                    <button className="btn small" onClick={() => mao.authAction(t.id, "cancel")}>
                      取消
                    </button>
                  </>
                ) : ph.cls === "ok" ? (
                  <>
                    <button className="btn small" onClick={() => act(() => mao.loginAction(t.id as "claude" | "codex", "relogin"))}>
                      重新登录
                    </button>
                    <button
                      className="btn small"
                      onClick={() => {
                        if (confirm(`退出 ${m.name} 的登录？（${t.ownLogin ? "只退出本应用里的账号，本机其他程序不受影响" : `和在终端里运行 ${t.id === "claude" ? "claude auth logout" : "codex logout"} 一样，其他使用它的程序也会退出登录`}）`)) act(() => mao.loginAction(t.id as "claude" | "codex", "logout"));
                      }}
                    >
                      退出登录
                    </button>
                  </>
                ) : (
                  <>
                    <button className="btn small primary" onClick={() => act(() => mao.loginAction(t.id as "claude" | "codex", "login"))}>
                      登录
                    </button>
                    {t.auth?.reason && authState !== "cancelled" && <span className="small muted">{t.auth.reason}</span>}
                  </>
                )}
              </div>
            ) : (
              <button className="btn small" onClick={onRecheck}>重新检测</button>
            )}
          </div>
        </div>
      )}
      {login && t.path && (
        <div className="agent-line agent-special">
          <span className="agent-label">
            <WorkspaceIcon name="account" />独立登录
            <Help wide>
              <p>关闭时，本应用和这台电脑上的 {program} 共用一个账号，在任何一边登录、退出或换号，另一边都会跟着变。</p>
              <p>打开后，本应用单独登录，可以用另一个账号。原来的登录保持不动，随时可以切回来。以前的对话能接着聊，你的设置、技能和规则继续沿用。</p>
              {t.id === "claude" && <p>使用「我的 Chrome」时，Chrome 里的 Claude 扩展要登录同一个账号。</p>}
            </Help>
          </span>
          <label className="agent-switch">
            <input type="checkbox" role="switch" checked={!!t.ownLogin} disabled={switching}
              onChange={(e) => {
                const on = e.target.checked;
                void act(async () => {
                  setSwitching(true);
                  try {
                    await mao.setOwnLogin(t.id as LoginId, on);
                  } finally { setSwitching(false); }
                });
              }} />
            {t.ownLogin ? "只用于本应用，不影响本机的 " + program : "和本机的 " + program + " 共用登录"}
          </label>
        </div>
      )}
      {t.id === "dsh" && (
        <KeyBox name="DeepSeek" stored={!!t.key?.stored} fromEnv={t.key?.env} keyUrl={m.keyUrl}
          onSave={key => mao.setApiKey("deepseek", key)} />
      )}

      {!job?.running && job && job.ok === false && (
        <div className="small bad-text">
          安装失败：{job.error}{" "}
          <button className="linkbtn" onClick={() => setShowLog((x) => !x)}>
            {showLog ? "收起日志" : "查看日志"}
          </button>
        </div>
      )}
      {!job?.running && job?.ok && t.path && (login || isAgy) && ph.cls !== "ok" && <div className="small ok-text">已安装，下一步：登录</div>}
      {showLog && job && <pre className="sc-log">{job.log.slice(-80).join("\n") || "(还没有输出)"}</pre>}
      {err && <div className="small bad-text">{err}</div>}
    </>
  );
}

const SETUP_CACHE = "setupInfoCache.v1";

export function useAgentSetup() {
  // last known state shows at once (settings opens instantly); a quick pass, then a full one with versions, update it in place
  const [info, setInfoRaw] = useState<SetupInfo | null>(() => {
    try {
      const cached = JSON.parse(localStorage.getItem(SETUP_CACHE) || "null");
      return Array.isArray(cached?.tools) && cached.jobs ? cached : null;
    } catch {
      return null;
    }
  });
  const setInfo = (u: SetupInfo | null | ((o: SetupInfo | null) => SetupInfo | null)) =>
    setInfoRaw((old) => {
      const n = typeof u === "function" ? u(old) : u;
      try {
        if (n) localStorage.setItem(SETUP_CACHE, JSON.stringify({ ...n, jobs: {} }));
      } catch { /* storage is only a warm-start cache */ }
      return n;
    });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // pushes from the main process carry no versions: keep the ones we have for the same program.
  // It also learns Gemini's login only by running agy, so after a restart (every update) keep the last confirmed one.
  const merge = (n: SetupInfo) =>
    setInfo((old) => ({
      ...n,
      tools: n.tools.map((t) => {
        const o = old?.tools.find((x) => x.id === t.id);
        if (!o || o.path !== t.path) return t;
        const signedIn = t.agy && !t.agy.loggingIn && t.agy.loggedIn === undefined && o.agy?.loggedIn;
        return { ...t, ...(t.version ? {} : { version: o.version, update: o.update }), ...(signedIn ? { agy: { ...t.agy!, loggedIn: true } } : {}) };
      }),
    }));
  const load = (ask = false) => mao.setupInfo(true, ask).then(merge);
  useEffect(() => {
    mao.setupInfo(false).then(merge).catch(() => {});
    load().catch(e => setError(cleanError(e)));
    const offs = [mao.onSetup(merge), mao.onEnvChanged(() => void load().catch(() => {}))];
    return () => offs.forEach((off) => off());
  }, []);
  const recheck = async () => {
    setBusy(true);
    setError("");
    try {
      await mao.status(true);
      await load(true);
    } catch (e) {
      setError(cleanError(e));
    } finally {
      setBusy(false);
    }
  };
  return { info, busy, error, recheck };
}

export function SetupFooter({ info }: { info: SetupInfo | null }) {
  const [copied, setCopied] = useState("");
  return (
    <div className="sc-foot">
      <button className="agent-action" disabled={copied === "正在复制…"} onClick={async () => {
        setCopied("正在复制…");
        await mao.copyDiagnostics().then(() => setCopied("已复制"), () => setCopied("复制失败，请重试"));
      }}>
        <WorkspaceIcon name="copy" />{copied || "复制诊断信息"}
      </button>
      {info?.toolsDir && (
        <button className="agent-action" onClick={() => mao.openPath(info.toolsDir)}
          title={[info.toolsDir, info.node && "Node.js " + info.node].filter(Boolean).join(" · ")}>
          <WorkspaceIcon name="folder" />工具文件夹
        </button>
      )}
    </div>
  );
}
