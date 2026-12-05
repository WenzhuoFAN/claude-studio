// Settings → 智能体 → 安装与登录: one card per command-line agent with its state
// (未安装 / 安装中 / 未登录 / 就绪) and the buttons to get there without a terminal.
import { useEffect, useState } from "react";
import type { InstallJob, MaoApi, SetupInfo, SetupTool } from "../../shared/types";
import { Avatar, IS_MAC } from "./App";
import geminiAvatar from "./assets/avatars/gemini.png";
import { toPngDataUrl } from "./Settings";

const mao = (window as unknown as { mao: MaoApi }).mao;
const cleanError = (e: any) => String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

const META: Record<SetupTool["id"], { name: string; desc: string; keyUrl?: string; keyName?: string; download?: string }> = {
  claude: { name: "Claude Code", desc: "组长：规划、委派、审查。需要 Claude 账号登录。" },
  codex: { name: "ChatGPT（Codex）", desc: "实现与重构，运行 OpenAI 的 Codex 命令行。需要 ChatGPT / OpenAI 账号登录。" },
  dsh: {
    name: "DeepSeek（dsh）",
    desc: "便宜的样板代码、测试、文档。需要 DeepSeek Harness 和 API Key。",
    keyUrl: "https://platform.deepseek.com/api_keys",
    keyName: "DEEPSEEK_API_KEY",
    download: "https://deepseek.com/harness/en/",
  },
  browser: { name: "浏览器", desc: "让 Claude 操作网页（打开、点击、填表、读内容、截图）。在输入框下方打开「🌐 浏览器」后生效。" },
  gemini: { name: "Gemini", desc: "长上下文通读、审查第二意见（可选）。用 Gemini CLI，需要 Google AI Studio 的 API Key。", keyUrl: "https://aistudio.google.com/apikey", keyName: "GEMINI_API_KEY" },
};

const AGY_DESC = "长上下文通读、审查第二意见（可选）。用 Antigravity CLI 和 Google AI Pro / Ultra 订阅额度，Google 账号登录，不需要 API Key。";

type Phase = { label: "未安装" | "安装中" | "未登录" | "登录中" | "缺少 Key" | "未连接" | "就绪"; cls: "off" | "busy" | "warn" | "ok" };
const ownChrome = (t: SetupTool) => t.id === "browser" && t.chrome?.mode === "own";
function phase(t: SetupTool, job: InstallJob | undefined, isAgy: boolean): Phase {
  if (ownChrome(t)) return t.chrome!.host || t.chrome!.extension ? { label: "就绪", cls: "ok" } : { label: "未连接", cls: "warn" };
  if (job?.running) return { label: "安装中", cls: "busy" };
  if (!t.path) return { label: "未安装", cls: "off" };
  if (t.id === "browser") return { label: "就绪", cls: "ok" };
  if (isAgy) {
    if (t.agy?.loggedIn) return { label: "就绪", cls: "ok" };
    if (t.agy?.loggingIn) return { label: "登录中", cls: "busy" };
    return { label: "未登录", cls: "warn" };
  }
  if (t.id === "claude" || t.id === "codex") {
    const s = t.auth?.state;
    if (s === "ok" || s === undefined) return { label: "就绪", cls: "ok" };
    if (s === "logging_in" || s === "needed" || s === "simulated") return { label: "登录中", cls: "busy" };
    return { label: "未登录", cls: "warn" };
  }
  return t.key?.stored || t.key?.env ? { label: "就绪", cls: "ok" } : { label: "缺少 Key", cls: "warn" };
}

function shortPath(p: string) {
  return p.replace(/^([A-Za-z]:\\Users\\[^\\]+|\/Users\/[^/]+|\/home\/[^/]+)/, "~");
}

function KeyBox({ t }: { t: SetupTool }) {
  const m = META[t.id];
  const id = t.id === "dsh" ? "deepseek" : "gemini";
  const [v, setV] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const save = async (key: string) => {
    setMsg(null);
    try {
      await mao.setApiKey(id, key);
      setV("");
      setMsg(key ? "✓ 已加密保存" : "已清除");
    } catch (e) {
      setMsg("✗ " + cleanError(e));
    }
  };
  return (
    <div className="sc-key">
      <div className="row">
        <input
          type="password"
          value={v}
          autoComplete="off"
          spellCheck={false}
          placeholder={t.key?.stored ? "已保存（加密）。输入新 Key 可替换" : t.key?.env ? `已在用环境变量 ${m.keyName}` : "粘贴 API Key"}
          onChange={(e) => setV(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && v.trim()) save(v);
          }}
        />
        <button className="btn small primary" disabled={!v.trim()} onClick={() => save(v)}>
          保存
        </button>
        {t.key?.stored && (
          <button className="btn small" onClick={() => save("")} title="删除应用里保存的 Key（环境变量里的不受影响）">
            清除
          </button>
        )}
        <button className="linkbtn" onClick={() => mao.openExternal(m.keyUrl!)}>
          去官网获取 Key ↗
        </button>
      </div>
      {msg && <div className={"small " + (msg.startsWith("✗") ? "bad-text" : "ok-text")}>{msg}</div>}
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
      <label className="check small">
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
  const c = t.chrome;
  if (!c) return null;
  const pick = async (m: "own" | "isolated") => {
    await mao.saveSettings({ browserMode: m });
    onRecheck();
  };
  const ready = c.host || c.extension;
  const [conn, setConn] = useState<string>("");
  return (
    <div className="bmode">
      <div className="seg small" role="radiogroup" aria-label="用哪个浏览器">
        <button role="radio" aria-checked={c.mode === "own"} className={c.mode === "own" ? "on" : ""} onClick={() => pick("own")}>
          我的 Chrome{ready ? "（推荐）" : ""}
        </button>
        <button role="radio" aria-checked={c.mode === "isolated"} className={c.mode === "isolated" ? "on" : ""} onClick={() => pick("isolated")}>
          独立浏览器
        </button>
      </div>
      {c.mode === "own" ? (
        <>
          <div className="muted small">
            Claude 直接在你已经打开的 Chrome 里操作：用你准备好的窗口和标签页，沿用你的登录状态（和 Claude 桌面版的 Claude in Chrome 一样）。只有 Claude 当组长时可用；ChatGPT / Gemini 当组长时用独立浏览器。
          </div>
          <div className="small">
            {c.host ? "✓ 这台电脑上已经设置过 Claude in Chrome" : c.extension ? "✓ 已安装 Claude 扩展（首次使用时自动完成连接）" : "✗ 还没找到 Claude in Chrome"}
            {conn && <span className="muted"> · {conn}</span>}
          </div>
          {!ready && (
            <div className="muted small">
              一次性设置：在 Chrome 里安装「Claude」扩展并登录你的 Claude 账号；然后在任意一个对话里打开「🌐 浏览器」发一次任务，Claude Code 会自动完成连接。做完点「重新检测」。
            </div>
          )}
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
        <div className="muted small">用应用自己的独立浏览器（Chromium），不碰你的 Chrome；登录状态单独保存。需要先一键安装。</div>
      )}
    </div>
  );
}

/** Gemini's 连接方式 switch: Google subscription (Antigravity CLI) / API key (Gemini CLI). */
function BackendSwitch({ t, onErr }: { t: SetupTool; onErr: (e: string | null) => void }) {
  const pick = (b: "agy" | "apikey") => {
    onErr(null);
    if (b !== t.backend) mao.setGeminiBackend(b).catch((e) => onErr(cleanError(e)));
  };
  return (
    <div className="row sc-actions">
      <span className="small muted">连接方式</span>
      <button className={"btn small" + (t.backend === "agy" ? " primary" : "")} onClick={() => pick("agy")} title="Antigravity CLI：用 Google AI Pro / Ultra 订阅，Google 账号登录">
        Google 订阅（Antigravity）
      </button>
      <button className={"btn small" + (t.backend === "apikey" ? " primary" : "")} onClick={() => pick("apikey")} title="Gemini CLI：用 Google AI Studio 的 API Key">
        API Key（Gemini CLI）
      </button>
    </div>
  );
}

function Card({ t: raw, jobs, onRecheck }: { t: SetupTool; jobs: SetupInfo["jobs"]; onRecheck: () => void }) {
  // Gemini on the Google subscription: the card shows Antigravity CLI's program, install job and login.
  const isAgy = raw.id === "gemini" && raw.backend === "agy";
  const t: SetupTool = isAgy ? { ...raw, path: raw.agy?.path ?? null, managed: !!raw.agy?.managed, version: raw.agy?.version } : raw;
  const tool = isAgy ? "agy" : t.id;
  const job = jobs[tool];
  const m = isAgy ? { ...META.gemini, desc: AGY_DESC } : META[t.id];
  const ph = phase(t, job, isAgy);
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
  return (
    <div className={"setup-card " + ph.cls}>
      <div className="sc-head">
        {t.id === "browser" ? (
          <span className="avatar img letter sc-av" style={{ width: 34, height: 34, background: "#2f6fd6", fontSize: 18 }}>🌐</span>
        ) : t.id === "gemini" ? <img className="sc-av" src={geminiAvatar} alt="" /> : <Avatar who={t.id === "dsh" ? "deepseek" : t.id} size={34} />}
        <div className="sc-title">
          <b>{m.name}</b>
          <span className={"sc-pill " + ph.cls}>{ph.label}</span>
        </div>
      </div>
      <div className="muted small">{m.desc}</div>
      {t.id === "gemini" && !job?.running && <BackendSwitch t={raw} onErr={setErr} />}
      {t.id === "browser" && <BrowserModeSwitch t={t} onRecheck={onRecheck} />}
      {t.path && !job?.running && !ownChrome(t) && (
        <div className="small sc-path" title={t.path}>
          {t.managed && <span className="tag">应用安装</span>} {t.version ? <span>{t.version} · </span> : null}
          <span className="muted">{shortPath(t.path)}</span>
        </div>
      )}

      {ownChrome(t) ? null : job?.running ? (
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
          {!t.agy?.loggedIn ? (
            <>
              <button className="btn small primary" onClick={() => act(() => mao.agyLogin())}>
                {t.agy?.loggingIn ? "重新打开登录窗口" : "登录"}
              </button>
              <span className="small muted">
                {t.agy?.loggingIn
                  ? "在弹出的终端窗口里回车选 Google OAuth，浏览器登录后把网页给的授权码粘贴回终端"
                  : "会打开一个终端窗口：选 Google OAuth → 浏览器登录 → 把授权码粘贴回终端"}
              </span>
            </>
          ) : !t.inTeam ? (
            <>
              <button className="btn small" onClick={() => act(async () => {
                    const a = await mao.addGemini();
                    await mao.setAgentAvatar(a.id, await toPngDataUrl(geminiAvatar)).catch(() => {});
                  })}>
                ＋ 加入团队
              </button>
              <span className="small muted">加入后 Claude 才会把任务派给 Gemini</span>
            </>
          ) : (
            <button className="btn small" onClick={() => act(() => mao.agyLogin())} title="在终端里查看额度（/usage）、换账号或修改设置">
              打开 Antigravity 终端
            </button>
          )}
          <button className="btn small" onClick={onRecheck}>
            重新检测
          </button>
        </div>
      ) : login ? (
        <div className="row sc-actions">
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
                  if (confirm(`退出 ${m.name} 的登录？（和在终端里运行 ${t.id === "claude" ? "claude auth logout" : "codex logout"} 一样，其他使用它的程序也会退出登录）`)) act(() => mao.loginAction(t.id as "claude" | "codex", "logout"));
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
        <>
          <KeyBox t={t} />
          {t.id === "gemini" && !t.inTeam && (
            <div className="row sc-actions">
              <button className="btn small" onClick={() => act(async () => {
                    const a = await mao.addGemini();
                    await mao.setAgentAvatar(a.id, await toPngDataUrl(geminiAvatar)).catch(() => {});
                  })}>
                ＋ 加入团队
              </button>
              <span className="small muted">加入后 Claude 才会把任务派给 Gemini</span>
            </div>
          )}
        </>
      )}

      {!job?.running && job && job.ok === false && (
        <div className="small bad-text">
          ✗ 安装失败：{job.error}{" "}
          <button className="linkbtn" onClick={() => setShowLog((x) => !x)}>
            {showLog ? "收起日志" : "查看日志"}
          </button>
        </div>
      )}
      {!job?.running && job?.ok && t.path && (login || isAgy) && ph.cls !== "ok" && <div className="small ok-text">✓ 已安装，下一步：登录</div>}
      {showLog && job && <pre className="sc-log">{job.log.slice(-80).join("\n") || "(还没有输出)"}</pre>}
      {err && <div className="small bad-text">✗ {err}</div>}
    </div>
  );
}

export function AgentSetupSection() {
  const [info, setInfo] = useState<SetupInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState("");
  // pushes from the main process carry no versions: keep the ones we have for the same program
  const merge = (n: SetupInfo) =>
    setInfo((old) => ({
      ...n,
      tools: n.tools.map((t) => {
        const o = old?.tools.find((x) => x.id === t.id);
        const r = t.version === undefined && o?.path === t.path ? { ...t, version: o?.version } : t;
        return r.agy && r.agy.version === undefined && o?.agy?.path === r.agy.path ? { ...r, agy: { ...r.agy, version: o.agy.version } } : r;
      }),
    }));
  const load = () => mao.setupInfo(true).then(setInfo);
  useEffect(() => {
    load();
    return mao.onSetup(merge);
  }, []);
  const recheck = async () => {
    setBusy(true);
    await mao.status(true);
    await load();
    setBusy(false);
  };
  if (!info) return <div className="muted small">正在检查已安装的程序…</div>;
  return (
    <div className="agent-setup" id="agent-setup">
      <h4>安装与登录</h4>
      <p className="muted small">
        缺什么就点「一键安装」：装在应用自己的文件夹里（不需要管理员权限，不改系统 PATH），装好后点「登录」在浏览器里登录，或填入 API Key。{IS_MAC ? "全程不用打开「终端」。" : ""}
      </p>
      <div className="setup-grid">
        {info.tools.map((t) => (
          <Card key={t.id} t={t} jobs={info.jobs} onRecheck={recheck} />
        ))}
      </div>
      <div className="row sc-foot">
        <button className="btn small" disabled={busy} onClick={recheck}>
          {busy ? "检测中…" : "重新检测"}
        </button>
        <button
          className="btn small"
          onClick={async () => {
            setCopied("…");
            await mao.copyDiagnostics().then(
              () => setCopied("✓ 已复制"),
              () => setCopied("复制失败"),
            );
          }}
        >
          {copied || "复制诊断信息"}
        </button>
        <button className="linkbtn" onClick={() => mao.openPath(info.toolsDir)} title={info.toolsDir}>
          工具文件夹{info.node ? `（Node.js ${info.node}）` : ""}
        </button>
      </div>
    </div>
  );
}
