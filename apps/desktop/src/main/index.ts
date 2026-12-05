import { app, BrowserWindow, clipboard, dialog, ipcMain, powerSaveBlocker, shell } from "electron";
import { resumeMessage } from "./resume";
import { clearLimit, earliestBack, memberState, noteDelegationError, noteDelegationOk, unavailable, type StatusSources } from "./memberstatus";
import { resolveGroup } from "../shared/groups";
import { checkPath, cleanGrants } from "./grants";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { readBoard } from "../../../../packages/bridge/src/board";
import path from "node:path";
import { redactText } from "../shared/redact";
import { agyCachedLogin, agyStatus, antigravityAgent, isAntigravity, openAgyLogin } from "./antigravity";
import { deepseekKey, freshUserEnv, locateAgy, locateCodex, locateDsh, killTree, loginShellEnv, managedGemini, useManagedPath, which } from "../../../../packages/bridge/src/locate";
import { applyKeys, keyInfo, setKey } from "./apikeys";
import { ToolInstaller } from "./tools";
import { browserMode, forgetVersions, setupInfo } from "./setup";
import { chromeConnected, chromeInfo } from "./chrome";
import type { Attachment, CodexModel, EnvStatus, RunOptions } from "../shared/types";
import { cleanStaging, preview, stageBlob, stageFiles } from "./attachments";

// macOS: an app started from Finder has a minimal PATH and no shell variables (API keys): load the login shell's.
loginShellEnv();
// Same id as the installer's shortcuts (build.appId): needed for Windows notifications and taskbar grouping.
if (process.platform === "win32") app.setAppUserModelId("io.github.claude-studio");
import { APP_NAME, BRIDGE, DATA, DEFAULT_WORKDIR, PACKAGED, ROOT, RUNS, USER_DIR, boardPath, locateClaude, migrateRepoData } from "./paths";
import { RunManager } from "./runs";
import { ProjectStore } from "./projects";
import { QuotaTracker } from "./quota";
import { AuthManager } from "./auth";
import { AGENTS_FILE, AgentStore } from "./agents";
import { callOpenAi, setStatusProvider, startAppServer } from "./appserver";
import { loadSettings, saveSettings } from "./settings";
import { Updater } from "./updater";
import { applyAgentPaths, refreshAgentPaths, detectAgentPath, diagnostics, testAgentPath } from "./agentpaths";
import { markQuitting, trayTest, notifyAway, onWindowClose, refreshTray, requestQuit, setupTray, showWindow } from "./tray";
// One instance per data folder: opening the shortcut again shows the window that is already running (maybe in the tray).
if (!app.requestSingleInstanceLock()) app.exit(0);
app.on("second-instance", () => showWindow());

let updater: Updater;
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, readFileSync } from "node:fs";
import os from "node:os";
import { extractAnswer, fillArgs, type AgentDef } from "../../../../packages/bridge/src/registry";
import type { AgentTestResult, GeminiBackend, Permission, Settings, SetupInfo, WorkGroup } from "../shared/types";
import { PERMISSIONS } from "../shared/types";

let win: BrowserWindow | null = null;
let runs: RunManager;
let projects: ProjectStore;
let quota: QuotaTracker;
let auth: AuthManager;
let agents: AgentStore;
let installer: ToolInstaller;
const setupCtx = () => ({ auth, installer, agents: () => agents.all(), gemini: locateGemini, backend: geminiBackend });
/** The Gemini member in the team (either 连接方式), if any. */
const geminiMember = () => agents.all().find((a) => a.type === "cli" && (isAntigravity(a) || /gemini/i.test(`${a.id} ${a.name} ${a.cli?.args ?? ""}`)));
/**
 * Gemini's 连接方式: the member in the team decides; else the saved choice; else Google subscription when
 * Antigravity CLI is installed or no Gemini API key is set up (Gemini CLI no longer takes Google login).
 */
function geminiBackend(): GeminiBackend {
  const m = geminiMember();
  if (m) return isAntigravity(m) ? "agy" : "apikey";
  const saved = loadSettings().geminiBackend;
  if (saved) return saved;
  const k = keyInfo("gemini");
  return locateAgy() || !(k.stored || k.env) ? "agy" : "apikey";
}
/**
 * Gemini joins the team by itself once its 连接方式 works (subscription: agy signed in; API key: Gemini CLI +
 * key), so it shows up top-left without hunting for 「＋ 加入团队」. Not again after the user removed it.
 */
function autoJoinGemini(s: SetupInfo) {
  const g = s.tools.find((t) => t.id === "gemini");
  if (!g || g.inTeam || geminiMember() || loadSettings().geminiRemoved) return;
  const ready = g.backend === "agy" ? !!g.agy?.path && g.agy.loggedIn === true : !!g.path && !!(g.key?.stored || g.key?.env);
  if (!ready) return;
  const p = agentPresets().find((x) => x.key === "gemini");
  if (!p?.def) return;
  try {
    agents.upsert(p.def);
    pushSetup();
  } catch {
    /* keep the card's 「＋ 加入团队」 */
  }
}
const osUser = () => {
  try {
    return os.userInfo().username;
  } catch {
    return path.basename(os.homedir());
  }
};
/**
 * While Claude is working, keep the computer from going to sleep on its own (a sleeping Mac / PC suspends
 * the task and its network calls fail on wake). The display may still turn off. 设置 → 窗口 → 运行任务时不睡眠.
 */
let awakeId: number | null = null;
function keepAwake(busy: boolean) {
  const want = busy && loadSettings().keepAwake !== false;
  if (want && awakeId === null) awakeId = powerSaveBlocker.start("prevent-app-suspension");
  else if (!want && awakeId !== null) {
    powerSaveBlocker.stop(awakeId);
    awakeId = null;
  }
}
/** Tell the window the 安装与登录 cards changed. */
let setupTimer: NodeJS.Timeout | null = null;
const pushSetup = () => {
  // at most every 300 ms (download progress)
  if (setupTimer) return;
  setupTimer = setTimeout(() => {
    setupTimer = null;
    if (win && !win.isDestroyed()) setupInfo(setupCtx(), false).then((s) => (autoJoinGemini(s), win?.webContents.send("setup", s))).catch(() => {});
  }, 300);
};
/** A program was installed / a key changed: look again everywhere. */
const envChangedAll = () => {
  refreshAgentPaths();
  forgetVersions();
  auth.recheckInstalled();
  win?.webContents.send("envChanged");
  pushSetup();
};

const safe = <T>(f: () => T): T | null => {
  try {
    return f();
  } catch {
    return null;
  }
};

function envStatus(): EnvStatus {
  return {
    claude: locateClaude(),
    codex: safe(locateCodex),
    dsh: safe(locateDsh),
    deepseekKey: !!safe(deepseekKey), // only a boolean ever leaves this function
    bridgeBuilt: existsSync(BRIDGE),
    root: ROOT,
    agents: Object.fromEntries((agents?.all() ?? []).filter((a) => !a.builtin).map((a) => [a.id, agentUnavailable(a)])),
  };
}

/** "" when a registry agent looks usable, otherwise a short reason. */
function agentUnavailable(a: AgentDef): string {
  if (!a.enabled) return "已停用";
  if (a.type === "cli") {
    const exe = a.cli?.exe ?? "";
    if (!exe) return "没有设置可执行文件";
    if (/[\\/]/.test(exe) && !existsSync(exe)) return "找不到可执行文件";
    return "";
  }
  if (a.type === "openai") return a.openai?.baseUrl ? "" : "没有设置接口地址";
  return "";
}

/** "测试连接": run a tiny prompt through the agent. */
async function testAgent(def: AgentDef, apiKey?: string | null): Promise<AgentTestResult> {
  const prompt = "This is a connection test. Reply with exactly: OK";
  if (def.type === "openai") {
    const key = apiKey ?? (def.id ? agents.secret(def.id) : null);
    const r = await callOpenAi({ ...def, openai: { baseUrl: def.openai?.baseUrl ?? "", model: def.openai?.model ?? "" } }, key, prompt, 120);
    return { ok: r.ok, text: r.text, error: r.error, durationSec: r.durationSec };
  }
  if (def.type === "cli") {
    const c = def.cli;
    if (!c?.exe) return { ok: false, text: "", error: "没有设置可执行文件", durationSec: 0 };
    const dir = mkdtempSync(path.join(os.tmpdir(), "studio-agent-test-"));
    const started = Date.now();
    const isScript = /\.(cmd|bat)$/i.test(c.exe);
    if (isScript && c.input === "arg") return { ok: false, text: "", error: ".cmd/.bat 只支持 stdin 方式传任务", durationSec: 0 };
    // fillArgs drops "-m {model}" as a pair when no model is set (a lone "-m" would eat the next flag)
    const args = fillArgs(c.args ?? "", { cwd: dir, task: c.input === "arg" ? prompt : "", model: def.defaultModel || "", effort: def.defaultEffort || "", dirs: "" });
    if (c.input === "arg" && !(c.args ?? "").includes("{task}")) args.push(prompt);
    return new Promise((resolve) => {
      let out = "";
      let err = "";
      const q = (a: string) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
      const { env } = freshUserEnv(); // pick up an API key the user set after the app started
      const p = isScript
        ? spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `""${c.exe}" ${args.map(q).join(" ")}"`], { cwd: dir, env, windowsHide: true, windowsVerbatimArguments: true })
        : spawn(c.exe, args, { cwd: dir, env, windowsHide: true });
      const timer = setTimeout(() => {
        killTree(p.pid);
        done(false, "超时（240s）");
      }, 240000); // cloud CLIs retry on "server busy" before answering
      let finished = false;
      const done = (ok: boolean, e?: string) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
        resolve({ ok, text: extractAnswer(c, out).slice(-2000), error: e, durationSec: Math.round((Date.now() - started) / 100) / 10 });
      };
      p.stdout?.on("data", (d) => (out += d));
      p.stderr?.on("data", (d) => (err += d));
      p.on("error", (e) => done(false, e.message));
      p.on("close", (code) => done(code === 0, code === 0 ? undefined : `退出码 ${code}${err ? "：" + err.trim().slice(-400) : ""}`));
      p.stdin?.end(c.input === "stdin" ? prompt : c.input === "stream-json" ? JSON.stringify({ event: "user", message: { content: prompt } }) + "\n" : "");
    });
  }
  return { ok: true, text: "内置智能体：请用环境检查和一次真实委派来验证。", durationSec: 0 };
}

/** Find Gemini CLI's node entry script (npm global install): returns node.exe + bundle/gemini.js, or null. */
function locateGemini(): { node: string; script: string } | null {
  const managed = managedGemini(); // installed by the app (Settings → 智能体 → 安装)
  if (managed) return managed;
  if (process.platform !== "win32") {
    // npm global bin/gemini is a symlink to …/@google/gemini-cli/bundle/gemini.js
    for (const g of which("gemini")) {
      try {
        const script = realpathSync(g);
        if (/\.js$/.test(script)) return { node: which("node")[0] ?? "node", script };
      } catch {
        /* broken link */
      }
    }
    return null;
  }
  const dirs: string[] = [];
  try {
    for (const p of execFileSync("where.exe", ["gemini.cmd"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).split(/\r?\n/)) if (p.trim()) dirs.push(path.dirname(p.trim()));
  } catch {
    /* not on PATH */
  }
  dirs.push(process.env.NVM_SYMLINK ?? "", "C:\\nvm4w\\nodejs", path.join(process.env.APPDATA ?? "", "npm"));
  for (const d of dirs) {
    if (!d) continue;
    const script = path.join(d, "node_modules", "@google", "gemini-cli", "bundle", "gemini.js");
    const node = existsSync(path.join(d, "node.exe")) ? path.join(d, "node.exe") : "node.exe";
    if (existsSync(script)) return { node, script };
  }
  return null;
}

/** Model choices for 设置 → 各智能体默认模型. API agents are asked (GET /models, with the stored key). */
async function agentModels(id: string): Promise<{ models: string[]; error?: string }> {
  const a = agents.get(id);
  if (!a) return { models: [] };
  if (a.builtin === "deepseek") return { models: ["deepseek-flash", "deepseek-v4-pro"] };
  if (isAntigravity(a)) {
    const s = await agyStatus();
    // "gemini-4-neon-high" → "gemini-4-neon": the reasoning level is chosen separately (--effort)
    const base = [...new Set((s?.models ?? []).map((m) => m.replace(/-(low|medium|high|xhigh|max)$/, "")))];
    return s?.ok ? { models: base } : { models: [], error: "Antigravity 还没登录" };
  }
  if (a.type === "cli" && /gemini/i.test(`${a.id} ${a.name} ${a.cli?.args ?? ""}`))
    return { models: ["gemini-3-flash-preview", "gemini-3.8-flash", "gemini-3-pro-preview"] };
  if (a.type === "openai" && a.openai?.baseUrl) {
    try {
      const key = agents.secret(a.id);
      const res = await fetch(`${a.openai.baseUrl.replace(/\/+$/, "")}/models`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(8000) });
      if (!res.ok) return { models: [], error: `HTTP ${res.status}` };
      const j: any = await res.json();
      const list = (Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : []).map((m: any) => String(m?.id ?? m?.name ?? m)).filter(Boolean);
      return { models: [...new Set<string>(list)].slice(0, 200) };
    } catch (e: any) {
      return { models: [], error: String(e?.message ?? e).slice(0, 200) };
    }
  }
  return { models: [] };
}

/** Ready-made agent definitions for 设置 →「从模板添加」. The avatar is a bundled image (renderer side). */
function agentPresets(): { key: string; label: string; note: string; def: AgentDef | null }[] {
  const g = locateGemini();
  const agy = locateAgy();
  if (geminiBackend() === "agy")
    return [
      {
        key: "gemini",
        label: "Gemini（Google 订阅，Antigravity CLI）",
        note: agy ? "用 Google AI Pro 账号登录（设置 → 智能体 → 安装与登录 → Gemini → 登录）" : "没找到 Antigravity CLI：在 设置 → 智能体 → 安装与登录 → Gemini 里一键安装",
        def: agy ? antigravityAgent(agy) : null,
      },
      ...otherPresets(),
    ];
  return [
    {
      key: "gemini",
      label: "Gemini CLI",
      note: g ? "需要用户环境变量 GEMINI_API_KEY（Google AI Studio 申请）" : "没找到 Gemini CLI：先运行 npm install -g @google/gemini-cli",
      def: g
        ? {
            id: "gemini",
            name: "Gemini",
            type: "cli",
            color: "#8E6CF0",
            role: "长上下文，适合通读整个项目、找 bug、代码审查第二意见、写文档；免费额度有限，不派大批量生成",
            canEdit: true,
            canRun: false,
            enabled: true,
            // Pro has no free quota on the Gemini API: default to Flash.
            defaultModel: "gemini-3-flash-preview",
            cli: {
              exe: g.node,
              args: `"${g.script}" -m {model} -p " " -o stream-json --approval-mode auto_edit --skip-trust --include-directories {dirs}`,
              input: "stdin",
              output: "jsonl",
              answerField: "content",
              healthCmd: `"${g.node}" -e "process.exit(process.env.GEMINI_API_KEY ? 0 : 1)"`,
              loginCmd: process.platform === "win32" ? "explorer.exe https://aistudio.google.com/apikey" : "/usr/bin/open https://aistudio.google.com/apikey",
            },
          }
        : null,
    },
    ...otherPresets(),
  ];
}

function otherPresets(): { key: string; label: string; note: string; def: AgentDef | null }[] {
  return [
    {
      key: "dafeiyu",
      label: "本地大肥鱼（llama.cpp 本地模型）",
      note: "OpenAI 兼容接口 http://127.0.0.1:18141/v1，不需要 Key",
      def: {
        id: "",
        name: "本地大肥鱼",
        type: "openai",
        color: "#4FB6D8",
        role: "本机运行的免费模型（DeepSeek V4.1-Flash 量化版，通过 OpenAI 兼容接口）：适合写文档、注释、简单函数和第二意见评审；速度较慢，不能直接改文件，由 Claude 落地。",
        canEdit: false,
        canRun: false,
        enabled: true,
        openai: { baseUrl: "http://127.0.0.1:18141/v1", model: "deepseek-v4.1-flash" },
      },
    },
  ];
}

let modelsCache: CodexModel[] | null = null;

/** Codex's own model catalog (`codex debug models`), visible models only. */
function codexModels(): Promise<CodexModel[]> {
  if (modelsCache) return Promise.resolve(modelsCache);
  const codex = safe(locateCodex);
  if (!codex) return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(codex, ["debug", "models"], { windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 30000 }, (err, stdout) => {
      if (err) return resolve([]);
      try {
        const j = JSON.parse(stdout);
        const list: any[] = Array.isArray(j) ? j : (j.models ?? []);
        modelsCache = list
          .filter((m) => m.visibility === "list")
          .map((m) => ({
            slug: String(m.slug),
            name: String(m.display_name ?? m.slug),
            description: String(m.description ?? ""),
            defaultEffort: String(m.default_reasoning_level ?? ""),
            efforts: (m.supported_reasoning_levels ?? []).map((l: any) => String(l.effort ?? l)).filter(Boolean),
          }));
        resolve(modelsCache);
      } catch {
        resolve([]);
      }
    });
  });
}

/** npm install (if needed) + npm run build in packages/bridge. */
function buildBridge(): Promise<{ ok: boolean; output: string }> {
  if (PACKAGED) return Promise.resolve({ ok: existsSync(BRIDGE), output: "安装版已内置 bridge" });
  const dir = path.join(ROOT, "packages", "bridge");
  const run = (args: string) =>
    new Promise<{ ok: boolean; output: string }>((resolve) => {
      execFile(process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : "/bin/sh", process.platform === "win32" ? ["/d", "/s", "/c", `npm ${args}`] : ["-c", `npm ${args}`], { cwd: dir, windowsHide: true, timeout: 300000 }, (err, so, se) =>
        resolve({ ok: !err, output: `${so}\n${se}`.trim().slice(-3000) }),
      );
    });
  return (async () => {
    if (!existsSync(path.join(dir, "node_modules"))) {
      const r = await run("install --no-audit --no-fund");
      if (!r.ok) return r;
    }
    return run("run build");
  })();
}

function createWindow() {
  // 外观「液态玻璃」: macOS — native window material (vibrancy) under translucent layers, traffic lights inside the
  // window; Windows 11 — Mica. 「经典」 or older systems: opaque as before.
  const glass = loadSettings().appearance !== "classic";
  const mac = process.platform === "darwin";
  const material: Partial<Electron.BrowserWindowConstructorOptions> = !glass
    ? {}
    : mac
      ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 18, y: 18 }, vibrancy: "under-window", visualEffectState: "active", backgroundColor: "#00000000" }
      : process.platform === "win32"
        ? { backgroundMaterial: "mica", backgroundColor: "#00000000" }
        : {};
  win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1100,
    minHeight: 640,
    backgroundColor: "#0f1115",
    ...material,
    title: APP_NAME,
    icon: path.join(app.getAppPath(), "build", process.platform === "win32" ? "icon.ico" : "icon.png"),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // Keep rendering live progress even when the window is behind other windows.
      backgroundThrottling: false,
    },
  });
  // Window title shows the running build, e.g. "Claude 的工作室 v1.0.1" (or "… 开发版").
  const title = `${APP_NAME} v${app.getVersion()}${PACKAGED ? "" : " 开发版"}`;
  win.setTitle(title);
  win.on("page-title-updated", (e) => e.preventDefault());
  // X hides to the tray (设置 → 关闭窗口时最小化到托盘); Ctrl+Q quits for real.
  win.on("close", (e) => onWindowClose(e));
  win.on("session-end", markQuitting); // Windows is logging off / shutting down
  win.webContents.on("before-input-event", (e, i) => {
    // (macOS: ⌘Q comes from the app menu and goes through before-quit)
    if (process.platform === "win32" && i.type === "keyDown" && i.control && !i.alt && !i.shift && i.key.toLowerCase() === "q") {
      e.preventDefault();
      requestQuit(false);
    }
  });
  // Never open external pages inside the app: links (also a plain click on a link in a message, which
  // would otherwise navigate this window away) go to the system browser. Other schemes (file:, javascript:,
  // custom app links) are never opened.
  const openOutside = (url: string) => {
    if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
  };
  win.webContents.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: "deny" };
  });
  const appUrl = () => win?.webContents.getURL() ?? "";
  const keepInApp = (e: Electron.Event, url: string) => {
    if (url.split("#")[0] === appUrl().split("#")[0]) return; // in-page anchor
    e.preventDefault();
    openOutside(url);
  };
  win.webContents.on("will-navigate", keepInApp);
  win.webContents.on("will-redirect", keepInApp);
  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else win.loadFile(path.join(__dirname, "../renderer/index.html"));
}

function registerIpc() {
  // fresh = 「重新检测」: look for the programs again (one may have been installed since)
  ipcMain.handle("status", (_e, fresh?: boolean) => {
    if (fresh) {
      refreshAgentPaths();
      auth.recheckInstalled();
    }
    return envStatus();
  });
  ipcMain.handle("defaultWorkdir", () => DEFAULT_WORKDIR);
  ipcMain.handle("pickDir", async (_e, current?: string) => {
    const r = await dialog.showOpenDialog(win!, {
      title: "选择工作目录",
      defaultPath: current || DEFAULT_WORKDIR,
      properties: ["openDirectory", "createDirectory"],
    });
    return r.canceled ? null : r.filePaths[0] ?? null;
  });
  ipcMain.handle("listRuns", () => runs.list());
  ipcMain.handle("getRun", (_e, id: string) => {
    const meta = runs.meta(id);
    return meta ? { meta, events: runs.events(id) } : null;
  });
  ipcMain.handle("listProjects", () => projects.list());
  ipcMain.handle("listAgents", () => agents.all());
  ipcMain.handle("agentAvatars", () => Object.fromEntries(agents.all().map((a) => [a.id, agents.avatarDataUrl(a.id)]).filter(([, v]) => v)));
  ipcMain.handle("agentPresets", () => agentPresets());
  ipcMain.handle("getUpdate", () => updater.status);
  ipcMain.handle("checkUpdate", () => updater.check());
  ipcMain.handle("installUpdate", () => (updater.status.state === "available" ? updater.install() : requestQuit(true)));
  ipcMain.handle("saveAgent", (_e, def: AgentDef, apiKey?: string | null) => agents.upsert(def, apiKey));
  ipcMain.handle("removeAgent", (_e, id: string) => {
    const a = agents.get(id);
    agents.remove(id);
    // the user took Gemini out of the team: do not add it back automatically
    if (a && geminiMember() === undefined && (isAntigravity(a) || (a.type === "cli" && /gemini/i.test(`${a.id} ${a.name} ${a.cli?.args ?? ""}`)))) saveSettings({ geminiRemoved: true });
  });
  ipcMain.handle("setAgentDefaults", (_e, id: string, model?: string | null, effort?: string | null) => agents.setDefaults(id, model == null ? null : String(model), effort == null ? null : String(effort)));
  ipcMain.handle("agentModels", (_e, id: string) => agentModels(id));
  ipcMain.handle("setAgentAvatar", (_e, id: string, png: string) => agents.setAvatar(id, png));
  ipcMain.handle("testAgent", (_e, def: AgentDef, apiKey?: string | null) => testAgent(def, apiKey));
  ipcMain.handle("chromeCheck", async () => {
    const c = locateClaude();
    return c ? chromeConnected(c, os.homedir()) : null;
  });
  ipcMain.handle("pickImage", async () => {
    const r = await dialog.showOpenDialog(win!, { title: "选择头像图片", properties: ["openFile"], filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp"] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    const f = r.filePaths[0];
    const ext = path.extname(f).slice(1).toLowerCase().replace("jpg", "jpeg");
    return `data:image/${ext};base64,` + readFileSync(f).toString("base64");
  });
  ipcMain.handle("pickExecutable", async () => {
    // macOS: CLIs have no extension, and may sit inside an .app bundle (Codex.app/Contents/Resources/codex).
    const r = await dialog.showOpenDialog(win!, process.platform === "win32" ? { title: "选择可执行文件", properties: ["openFile"], filters: [{ name: "程序", extensions: ["exe", "cmd", "bat", "com"] }, { name: "全部", extensions: ["*"] }] } : { title: "选择可执行文件", properties: ["openFile", "treatPackageAsDirectory", "showHiddenFiles"] });
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
  ipcMain.handle("setupInfo", async (_e, v?: boolean) => {
    const s = await setupInfo(setupCtx(), !!v);
    autoJoinGemini(s);
    return s;
  });
  ipcMain.handle("installTool", async (_e, id: string) => {
    if (!["claude", "codex", "gemini", "agy", "browser", "node"].includes(id)) throw new Error("这个程序不能自动安装");
    const ok = await installer.install(id as any);
    envChangedAll();
    return ok;
  });
  ipcMain.handle("cancelInstall", (_e, id: string) => installer.cancel(id as any));
  ipcMain.handle("loginAction", async (_e, id: string, action: string) => {
    if (id !== "claude" && id !== "codex") throw new Error("未知的智能体");
    if (action === "logout") await auth.logout(id);
    else await auth.login(id, action === "relogin");
    pushSetup();
  });
  ipcMain.handle("setApiKey", (_e, id: string, key: string) => {
    if (id !== "deepseek" && id !== "gemini") throw new Error("未知的 Key");
    setKey(id, String(key ?? ""));
    if (id === "deepseek") quota.refreshDeepseek();
    win?.webContents.send("envChanged");
    pushSetup();
  });
  ipcMain.handle("setGeminiBackend", (_e, b: string) => {
    if (b !== "agy" && b !== "apikey") throw new Error("未知的连接方式");
    saveSettings({ geminiBackend: b });
    const m = geminiMember();
    if (m && (isAntigravity(m) ? "agy" : "apikey") !== b) {
      // Same member, other program: keep id / name / avatar / on-off; models differ, so back to its default.
      const p = agentPresets().find((x) => x.key === "gemini");
      if (!p?.def) throw new Error(b === "agy" ? "没有找到 Antigravity CLI，请先一键安装" : "没有找到 Gemini CLI，请先一键安装");
      agents.upsert({ ...p.def, id: m.id, name: m.name, color: m.color, enabled: m.enabled, avatar: m.avatar });
    }
    pushSetup();
  });
  ipcMain.handle("agyLogin", () => openAgyLogin(pushSetup));
  ipcMain.handle("addGemini", async () => {
    saveSettings({ geminiRemoved: false });
    const p = agentPresets().find((x) => x.key === "gemini");
    if (!p?.def) throw new Error("没有找到 Gemini CLI，请先安装");
    const existing = agents.all().find((a) => a.id === p.def!.id || a.name === p.def!.name);
    const saved = agents.upsert({ ...p.def, id: existing?.id ?? p.def.id });
    pushSetup();
    return saved;
  });
  ipcMain.handle("openLink", (_e, url: string) => {
    const u = String(url ?? "");
    if (/^(https?:\/\/|mailto:)\S+$/i.test(u)) shell.openExternal(u);
  });
  ipcMain.handle("openExternal", (_e, url: string) => {
    if (/^https:\/\/[\w.-]+(\/\S*)?$/.test(String(url))) shell.openExternal(String(url));
  });
  ipcMain.handle("getSettings", () => loadSettings());
  ipcMain.handle("saveSettings", (_e, s: Partial<Settings>) => {
    const before = JSON.stringify(loadSettings().agentPaths ?? {});
    const next = saveSettings(s);
    if (JSON.stringify(next.agentPaths ?? {}) !== before) {
      applyAgentPaths(next);
      auth.recheckInstalled();
      win?.webContents.send("envChanged");
    }
    return next;
  });
  ipcMain.handle("detectAgentPath", (_e, id) => (id === "claude" || id === "codex" || id === "dsh" ? detectAgentPath(id) : null));
  ipcMain.handle("testAgentPath", (_e, id, p) => testAgentPath(id, String(p ?? "")));
  ipcMain.handle("copyDiagnostics", async () => {
    // the copied text is meant to be pasted somewhere: no user-name paths in it either
    const text = redactText(await diagnostics(loadSettings()), { home: os.homedir(), user: osUser(), projects: projects.list().map((p) => p.folder) });
    clipboard.writeText(text);
    return text;
  });
  ipcMain.handle("appInfo", () => ({ version: app.getVersion(), packaged: PACKAGED, userDir: USER_DIR, dataDir: DATA, runsDir: RUNS, resDir: PACKAGED ? process.resourcesPath : ROOT, electron: process.versions.electron, home: os.homedir(), user: osUser() }));
  ipcMain.handle("refreshBalance", () => quota.refreshDeepseek());
  ipcMain.handle("getBoard", (_e, pid: string) => readBoard(boardPath(pid)));
  ipcMain.handle("getActivity", () => runs.activity());
  ipcMain.handle("getQuota", () => quota.q);
  ipcMain.handle("getAuth", () => auth.info);
  ipcMain.handle("authAction", (_e, agent: string, action: "reopen" | "cancel" | "retry") => {
    if (action === "reopen") auth.reopen(agent);
    else if (action === "cancel") auth.cancel(agent);
    else if (action === "retry") auth.retry(agent);
  });
  ipcMain.handle("createProject", (_e, name: string, folder: string) => projects.create(name, folder));
  ipcMain.handle("resumeRun", (_e, id: string) => {
    const m = runs.meta(id);
    if (!m) throw new Error("没有这个对话");
    if (!m.sessionId) throw new Error("这个对话还没有可继续的会话：请直接重新描述任务");
    runs.send(id, resumeMessage(m, runs.events(id)));
  });
  ipcMain.handle("renameProject", (_e, id: string, name: string) => projects.rename(id, name));
  ipcMain.handle("setProjectPermission", (_e, id: string, p: string) => {
    if (!PERMISSIONS.includes(p as Permission)) throw new Error("未知的权限模式");
    projects.setPermission(id, p as Permission);
  });
  ipcMain.handle("setProjectBrowser", (_e, id: string, on: boolean) => projects.setBrowser(id, !!on));
  ipcMain.handle("setProjectFailover", (_e, id: string, on: boolean) => projects.setFailover(id, !!on));
  ipcMain.handle("setProjectMemberOrder", (_e, id: string, ids: unknown) => projects.setMemberOrder(id, Array.isArray(ids) ? ids.map(String) : []));
  // what Codex uses when the app passes no model / effort: its own config.toml (no secrets in these two keys)
  // DeepSeek's configured model, read once in the background (dsh --dump-config; only that value is kept)
  let dshDefault: string | undefined;
  try {
    const dsh = locateDsh();
    execFile(dsh, ["--profile", "headless", "--dump-config"], { windowsHide: true, timeout: 30000, shell: /\.(cmd|bat)$/i.test(dsh) }, (_err, out) => {
      const block = String(out ?? "").split(/\r?\n(?=- id:)/).find((b) => /^- id: agent-default-model\b/.test(b.trim()));
      dshDefault = block?.match(/^\s*model:\s*['"]?([\w.:-]+)/m)?.[1] ?? (out ? "deepseek-flash" : undefined);
    });
  } catch {
    /* no dsh */
  }
  ipcMain.handle("toolDefaults", () => {
    const out: { codex?: { model?: string; effort?: string }; deepseek?: { model?: string } } = {};
    try {
      const f = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "config.toml");
      const top = readFileSync(f, "utf8").split(/^\[/m)[0]; // top-level keys only (before the first [table])
      const get = (k: string) => top.match(new RegExp(`^\\s*${k}\\s*=\\s*"([^"]*)"`, "m"))?.[1];
      out.codex = { model: get("model"), effort: get("model_reasoning_effort") };
    } catch {
      /* no config */
    }
    out.deepseek = { model: dshDefault };
    return out;
  });
  ipcMain.handle("saveWorkGroup", (_e, id: string, g: WorkGroup | null, del?: string) => projects.saveGroup(id, g, del ? String(del) : undefined));
  ipcMain.handle("setProjectGroup", (_e, id: string, gid: string) => projects.setGroup(id, String(gid ?? "")));
  ipcMain.handle("setProjectRules", (_e, id: string, rules: unknown, on: boolean) => {
    const r = cleanRules(rules);
    if (r) projects.setAllowRules(id, r, !!on);
  });
  ipcMain.handle("removeProject", (_e, id: string) => projects.remove(id));
  ipcMain.handle("createFolder", (_e, parent: string, name: string) => {
    if (!parent || !path.isAbsolute(parent) || !existsSync(parent)) throw new Error("请先选择一个已存在的上级文件夹");
    const clean = String(name ?? "").trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, "");
    if (!clean) throw new Error("文件夹名称无效");
    const dir = path.join(parent, clean);
    mkdirSync(dir, { recursive: true });
    return dir;
  });
  ipcMain.handle("startRun", (_e, task: string, projectId: string, options?: Partial<RunOptions>, attachments?: Attachment[]) => {
    if (!task?.trim() && !attachments?.length) throw new Error("任务不能为空");
    task = String(task ?? "");
    const project = projects.get(projectId);
    if (!project || project.removed) throw new Error("请先选择一个项目");
    if (!existsSync(project.folder)) throw new Error(`项目文件夹不存在：${project.folder}`);
    const workdir = project.folder;
    const st = envStatus();
    if (!st.claude) throw new Error(process.platform === "win32" ? "找不到 Claude Code（claude.exe），无法开始。可以在「设置 → 智能体 → 程序路径」里指定它的位置。" : "找不到 Claude Code（claude），无法开始。可以在「设置 → 智能体 → 程序路径」里指定它的位置。");
    if (!st.bridgeBuilt) throw new Error("bridge 还没编译，请先点上方提示里的「编译 bridge」。");
    return runs.start(task.trim(), workdir, project.id, cleanOptions(options), Array.isArray(attachments) ? attachments : []);
  });
  ipcMain.handle("renameRun", (_e, id: string, title: string) => runs.rename(String(id), String(title ?? "")));
  ipcMain.handle("setRunOptions", (_e, id: string, o: Partial<RunOptions>) => runs.setOptions(id, cleanOptions(o)));
  ipcMain.handle("stageFiles", (_e, paths: string[]) => stageFiles(Array.isArray(paths) ? paths.map(String) : []));
  ipcMain.handle("stageBlob", (_e, name: string, mime: string, data: Uint8Array) => stageBlob(String(name ?? ""), String(mime ?? ""), data));
  ipcMain.handle("pickAttachments", async () => {
    const r = await dialog.showOpenDialog(win!, { title: "选择要附加的文件", properties: ["openFile", "multiSelections"] });
    return r.canceled ? { files: [], errors: [] } : stageFiles(r.filePaths);
  });
  ipcMain.handle("attachmentPreview", (_e, p: string) => preview(p));
  ipcMain.handle("pickPaths", async (_e, kind: string) => {
    const r = await dialog.showOpenDialog(win!, {
      title: kind === "file" ? "选择要交给智能体的文件（原地访问，不复制）" : "选择要交给智能体的文件夹（原地访问，不复制）",
      properties: [kind === "file" ? "openFile" : "openDirectory", "multiSelections"],
    });
    return r.canceled ? [] : r.filePaths.map(checkPath);
  });
  ipcMain.handle("checkPath", (_e, p: string) => checkPath(String(p ?? "")));
  ipcMain.handle("sandboxAccess", async (_e, projectId: string) => {
    const p = projects.get(projectId);
    if (!p) throw new Error("没有这个项目");
    return { folder: p.folder, ok: await hasFullControl(p.folder) };
  });
  ipcMain.handle("grantSandbox", async (_e, projectId: string) => {
    // Only a registered project's folder, never an arbitrary path from the renderer.
    const p = projects.get(projectId);
    if (!p || p.removed || !existsSync(p.folder)) throw new Error("项目文件夹不存在");
    return grantFullControl(p.folder);
  });
  ipcMain.handle("openRunLogs", (_e, id: string) => {
    const d = runs.runDir(id);
    if (existsSync(d)) shell.openPath(d);
  });
  ipcMain.handle("codexModels", () => codexModels());
  ipcMain.handle("buildBridge", () => buildBridge());
  ipcMain.handle("sendMessage", (_e, id: string, text: string, attachments?: Attachment[]) => runs.send(id, text, attachments));
  ipcMain.handle("steerRun", (_e, id: string, text: string, attachments: Attachment[] | undefined, mode: string) =>
    runs.steer(id, String(text ?? ""), attachments, mode === "redirect" ? "redirect" : "steer"),
  );
  ipcMain.handle("stopRun", (_e, id: string) => runs.stop(id));
  ipcMain.handle("openPath", (_e, p: string) => {
    if (existsSync(p)) shell.openPath(p);
  });
}

/** Command rules from the renderer: Bash(...) / PowerShell(...) only, no newlines. */
function cleanRules(r: unknown): string[] | undefined {
  if (!Array.isArray(r)) return undefined;
  const out = r.map(String).filter((x) => /^(Bash|PowerShell)\([^\r\n()]{1,200}\)$/.test(x));
  return out.length ? [...new Set(out)].slice(0, 50) : undefined;
}

/** Validate run options from the renderer; missing Claude choices (older renderer) fall back to 设置. */
function cleanOptions(options?: Partial<RunOptions>): RunOptions {
  const s = loadSettings();
  const opts: RunOptions = {
    splitSmall: !!options?.splitSmall,
    codexModel: String(options?.codexModel ?? ""),
    codexEffort: String(options?.codexEffort ?? ""),
    claudeModel: String(options?.claudeModel ?? s.claudeModel ?? "").trim(),
    claudeEffort: String(options?.claudeEffort ?? s.claudeEffort ?? ""),
    paths: cleanGrants(options?.paths),
    permission: PERMISSIONS.includes(options?.permission as Permission) ? (options!.permission as Permission) : "whitelist",
    allowOnce: cleanRules(options?.allowOnce),
    browser: !!options?.browser,
    groupId: /^[\w-]{1,40}$/.test(String(options?.groupId ?? "")) ? String(options!.groupId) : undefined,
  };
  if (opts.claudeModel && !/^[\w.\-:\[\]]+$/.test(opts.claudeModel)) throw new Error(`Claude 模型名称无效：${opts.claudeModel}`);
  if (opts.claudeEffort && !/^[a-z]+$/.test(opts.claudeEffort)) throw new Error(`Claude 思考等级无效：${opts.claudeEffort}`);
  if (opts.codexModel && !/^[\w.\-:]+$/.test(opts.codexModel)) throw new Error(`Codex 模型名称无效：${opts.codexModel}`);
  if (opts.codexEffort && !/^[a-z]+$/.test(opts.codexEffort)) throw new Error(`Codex 推理强度无效：${opts.codexEffort}`);
  return opts;
}

// ---------------------------------------------------------------- DeepSeek sandbox access
// dsh's Windows sandbox re-labels the workspace before running a command, which needs Full Control
// (WRITE_OWNER). Folders under the user profile have it; folders on other drives often only give
// "Modify" to Authenticated Users. Granting the signed-in user Full Control on the project folder fixes it.
const currentUser = () => `${process.env.USERDOMAIN ?? os.hostname()}\\${process.env.USERNAME ?? os.userInfo().username}`;

function icacls(args: string[], timeoutMs = 300_000): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    execFile("icacls.exe", args, { windowsHide: true, timeout: timeoutMs, encoding: "buffer", maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      // icacls prints in the OEM code page; the parts we look at (user names, rights) are ASCII.
      const out = Buffer.concat([stdout as Buffer, stderr as Buffer]).toString("latin1");
      resolve({ code: err ? ((err as any).code ?? 1) : 0, out });
    });
  });
}

async function hasFullControl(folder: string): Promise<boolean> {
  if (!existsSync(folder)) return false;
  if (process.platform !== "win32") return true; // the Windows sandbox ACL step does not exist elsewhere
  const { code, out } = await icacls([folder], 20_000);
  if (code !== 0) return false;
  const user = (process.env.USERNAME ?? "").toLowerCase();
  return out
    .toLowerCase()
    .split(/\r?\n/)
    .some((l) => (l.includes(`\\${user}:`) || l.includes(` ${user}:`) || l.trimStart().startsWith(`${user}:`)) && /\(f\)/.test(l) && !/\(io\)/.test(l));
}

async function grantFullControl(folder: string): Promise<{ ok: boolean; output: string }> {
  if (process.platform !== "win32") return { ok: true, output: "这个系统不需要额外授权" };
  const { code, out } = await icacls([folder, "/grant", `${currentUser()}:(OI)(CI)(F)`]);
  const ok = code === 0 && (await hasFullControl(folder));
  return { ok, output: ok ? `已授予：${currentUser()} 对 ${folder} 的完全控制权限` : `授予失败（${code}）：${out.trim().slice(0, 400)}` };
}

/**
 * Automation for screenshots / smoke tests:
 *   MAO_AUTORUN_TASK, MAO_AUTORUN_WORKDIR   start a run when the window is ready
 *   MAO_SCREENSHOT=<png path>                capture the window when that run ends
 *   MAO_AUTOQUIT=1                           quit after the capture
 */
/**
 * MAO_UI_SCRIPT=<js file>: run a script in the page that drives the real UI (clicks, typing) for demos/tests.
 * The script can print "__SHOT__:<png path>" to take a screenshot, "__SIZE__:w,h" to resize the window, "__CLOSE__" (the X button),
 * "__TRAY__:click|menu:<label>|state" (tray, result logged as [tray]) and "__QUIT__" to close the app.
 */
function uiScript() {
  const f = process.env.MAO_UI_SCRIPT;
  if (!f || !win || PACKAGED) return; // development builds only
  win.webContents.on("console-message", (_e: unknown, _level: number, message: string) => {
    if (message.startsWith("__SHOT__:")) capture(message.slice(9).trim());
    else if (message.startsWith("__SIZE__:")) {
      const [w, h] = message.slice(9).split(",").map(Number);
      win?.setSize(w, h);
    } else if (message === "__CLOSE__") win?.close(); // same path as the X button
    else if (message.startsWith("__TRAY__:")) console.log("[tray]", trayTest(message.slice(9)));
    else if (message === "__FAKE_UPDATE__") {
      updater.status = { ...updater.status, state: "ready", version: "9.9.9" };
      updater.emit("changed", updater.status);
    } else if (message === "__QUIT__") setTimeout(() => app.quit(), 3000);
  });
  win.webContents.executeJavaScript(readFileSync(f, "utf8")).catch(() => {});
}

async function capture(shot: string) {
  if (!win) return;
  // An occluded window may not repaint; bring it to the front and force a repaint first.
  win.show();
  win.moveTop();
  win.focus();
  win.webContents.invalidate();
  await new Promise((r) => setTimeout(r, 2500));
  const img = await win.webContents.capturePage();
  mkdirSync(path.dirname(shot), { recursive: true });
  writeFileSync(shot, img.toPNG());
}

function autorun() {
  uiScript();
  // MAO_SHOW_RUN=<run id|latest> + MAO_SCREENSHOT: open an existing run and capture it (no new task).
  const show = process.env.MAO_SHOW_RUN;
  if (show && win) {
    const id = show === "latest" ? runs.list().find((r) => r.status === "done")?.id : show;
    if (id) win.webContents.send("selectRun", id);
    const shot = process.env.MAO_SCREENSHOT;
    setTimeout(async () => {
      if (shot) await capture(shot);
      if (process.env.MAO_AUTOQUIT === "1") app.quit();
    }, 1500);
    return;
  }
  const task = process.env.MAO_AUTORUN_TASK;
  if (!task || !win) return;
  const workdir = process.env.MAO_AUTORUN_WORKDIR || DEFAULT_WORKDIR;
  mkdirSync(workdir, { recursive: true });
  const project = projects.findByFolder(workdir) ?? projects.create(process.env.MAO_AUTORUN_PROJECT || path.basename(workdir), workdir);
  const meta = runs.start(task, workdir, project.id, {
    splitSmall: process.env.MAO_AUTORUN_SPLIT === "1",
    codexModel: process.env.MAO_AUTORUN_CODEX_MODEL ?? "",
    codexEffort: process.env.MAO_AUTORUN_CODEX_EFFORT ?? "",
    // MAO_AUTORUN_GROUP: a work group id of that project (tests of non-Claude leads)
    ...(process.env.MAO_AUTORUN_GROUP ? { groupId: process.env.MAO_AUTORUN_GROUP } : {}),
    ...(process.env.MAO_AUTORUN_PERMISSION ? { permission: process.env.MAO_AUTORUN_PERMISSION as any } : {}),
  });
  win.webContents.send("selectRun", meta.id);
  const shot = process.env.MAO_SCREENSHOT;
  // MAO_AUTORUN_TASK2: a second conversation in the same project, started MAO_AUTORUN_TASK2_DELAY seconds later.
  const task2 = process.env.MAO_AUTORUN_TASK2;
  const waitFor = new Set<string>([meta.id]);
  let focus = meta.id;
  if (task2) {
    setTimeout(() => {
      const m2 = runs.start(task2, workdir, project.id, { splitSmall: false, codexModel: process.env.MAO_AUTORUN_CODEX_MODEL ?? "", codexEffort: process.env.MAO_AUTORUN_CODEX_EFFORT ?? "" });
      waitFor.add(m2.id);
      focus = m2.id;
      win?.webContents.send("selectRun", m2.id);
    }, Number(process.env.MAO_AUTORUN_TASK2_DELAY ?? 20) * 1000);
    // MAO_SCREENSHOT_DECISION: capture shortly after the first priority decision is posted.
    const decisionShot = process.env.MAO_SCREENSHOT_DECISION;
    if (decisionShot) {
      const onNote = (id: string, ev: { k: string; kind?: string; mine?: boolean }) => {
        if (ev.k !== "note" || ev.kind !== "decision" || !ev.mine) return;
        runs.off("event", onNote);
        win?.webContents.send("selectRun", id);
        setTimeout(() => capture(decisionShot), 3000);
      };
      runs.on("event", onNote);
    }
  }
  const onEv = async (id: string, ev: { k: string }) => {
    if (!waitFor.has(id) || ev.k !== "exit") return;
    waitFor.delete(id);
    if (waitFor.size > 0 || (task2 && focus === meta.id)) return;
    runs.off("event", onEv);
    if (shot) {
      win?.webContents.send("selectRun", focus);
      await new Promise((r) => setTimeout(r, 1500));
      await capture(shot);
    }
    if (process.env.MAO_AUTOQUIT === "1") app.quit();
  };
  runs.on("event", onEv);
  // MAO_SCREENSHOT_LIVE: also capture once a worker has been busy for a while (shows live progress).
  const live = process.env.MAO_SCREENSHOT_LIVE;
  if (live) {
    let n = 0;
    const onWorker = (id: string, ev: { k: string }) => {
      if (id !== meta.id || ev.k !== "worker" || ++n < 6) return;
      runs.off("event", onWorker);
      setTimeout(() => capture(live), 4000);
    };
    runs.on("event", onWorker);
  }
  // MAO_SCREENSHOT_AT=<png> + MAO_SCREENSHOT_AT_SEC: capture at a fixed time after start.
  if (process.env.MAO_SCREENSHOT_AT) {
    const at = process.env.MAO_SCREENSHOT_AT;
    setTimeout(() => capture(at), Number(process.env.MAO_SCREENSHOT_AT_SEC ?? 30) * 1000);
  }
  const stopAfter = Number(process.env.MAO_AUTOSTOP_AFTER_SEC ?? 0);
  if (stopAfter > 0) setTimeout(() => runs.stop(meta.id), stopAfter * 1000);
}

/**
 * Watch every project's board: forward changes to the UI and drop new notes into the chats
 * of the conversations they are addressed to (only those that are running or directly addressed).
 */
function watchBoards() {
  const seen = new Map<string, { mtime: number; lastNoteAt: number }>();
  const tick = () => {
    for (const p of projects.list()) {
      const f = boardPath(p.id);
      let mtime = 0;
      try {
        mtime = statSync(f).mtimeMs;
      } catch {
        continue;
      }
      const s = seen.get(p.id);
      if (s && s.mtime === mtime) continue;
      const b = readBoard(f);
      const maxAt = b.notes.reduce((m, n) => Math.max(m, n.at), 0);
      if (s) {
        for (const n of b.notes.filter((n) => n.at > s.lastNoteAt)) {
          const fromTitle = n.from === "app" ? "系统" : (b.conversations[n.from]?.title ?? n.from);
          for (const r of runs.list()) {
            if (r.projectId !== p.id) continue;
            const mine = r.id === n.from;
            const addressed = n.to === r.id || (n.to === "all" && r.status === "running");
            if (mine || addressed) runs.pushExternal(r.id, { k: "note", from: n.from, fromTitle, to: n.to, kind: n.kind, text: n.text, mine });
          }
        }
      }
      seen.set(p.id, { mtime, lastNoteAt: Math.max(maxAt, s?.lastNoteAt ?? 0) });
      win?.webContents.send("boardChanged", p.id, b);
    }
  };
  tick();
  setInterval(tick, 1000);
}

/** Runs from before projects existed go into a project named 「测试」 (folder: sandbox). Logs stay where they are. */
function migrateLegacyRuns() {
  const orphans = runs.list().filter((r) => !r.projectId);
  if (!orphans.length) return;
  if (PACKAGED) return;
  const pid = projects.ensureLegacy("测试", path.join(ROOT, "sandbox"));
  for (const r of orphans) runs.setProject(r.id, pid);
}

app.whenReady().then(async () => {
  migrateRepoData();
  applyAgentPaths(loadSettings()); // 「程序路径」 overrides, before anything looks for the CLIs
  useManagedPath(); // app-installed Node.js / CLIs (userData/tools) first on PATH for everything we start
  applyKeys(); // DEEPSEEK_API_KEY / GEMINI_API_KEY saved in Settings
  installer = new ToolInstaller();
  installer.on("changed", () => pushSetup());
  cleanStaging();
  agents = new AgentStore();
  const appSrv = await startAppServer(agents);
  agents.on("changed", (list) => win?.webContents.send("agentsChanged", list));
  // live member availability (login / key / quota / usage limits reported by delegations), for the lead and the bridge
  const statusSrc: StatusSources = {
    auth: () => auth.info,
    quota: () => {
      // asked before every lead turn and delegation: keep Codex's numbers recent (read again in the background)
      quota.refreshCodexIfStale(2 * 60 * 1000);
      return quota.q;
    },
    installed: (id) => {
      const a = agents.get(id);
      if (id === "codex") return !!safe(locateCodex);
      if (id === "deepseek") return !!safe(locateDsh);
      if (a && isAntigravity(a)) return !!locateAgy();
      return true;
    },
    hasKey: (id) => {
      const k = keyInfo(id === "deepseek" ? "deepseek" : "gemini");
      return k.stored || k.env || (id === "deepseek" && !!safe(deepseekKey));
    },
    agyLogin: () => {
      agyStatus().catch(() => {}); // refreshes in the background when the cached answer is over a minute old
      return agyCachedLogin();
    },
    isAgy: (id) => {
      const a = agents.get(id);
      return !!a && isAntigravity(a);
    },
  };
  setStatusProvider(() => unavailable(agents.all().filter((a) => a.enabled).map((a) => a.id), statusSrc));
  runs = new RunManager({
    agents: () => agents.all(),
    settings: loadSettings,
    agentsFile: AGENTS_FILE,
    appUrl: appSrv.url,
    appToken: appSrv.token,
    projectRules: (pid) => projects.get(pid)?.allowRules ?? [],
    group: (m) => resolveGroup(m.projectId ? projects.get(m.projectId) : undefined, m.options?.groupId, agents.all()),
    memberState: (id) => memberState(id, statusSrc),
    onDelegateResult: (who, ok, text) => (ok ? noteDelegationOk(who) : noteDelegationError(who, text)),
    autoFailover: (m) => (m.projectId ? projects.get(m.projectId)?.autoFailover !== false : true),
    earliestBack: (ids) => earliestBack(ids, quota.q),
    browserMode: () => browserMode(),
  });
  projects = new ProjectStore();
  migrateLegacyRuns();
  runs.on("event", (id, ev) => win?.webContents.send("runEvent", id, ev));
  runs.on("runs", (list) => win?.webContents.send("runsChanged", list));
  runs.on("activity", (a) => {
    win?.webContents.send("activity", a);
    keepAwake((a.claude ?? 0) > 0);
  });
  auth = new AuthManager();
  auth.findAgent = (id) => agents.get(id);
  auth.on("changed", (a) => {
    win?.webContents.send("auth", a);
    pushSetup();
  });
  runs.on("claudeAuthSuspect", () => auth.claudeMaybeLoggedOut());
  auth.checkAll();
  // startup: add Gemini to the team if its 连接方式 is already set up (signed in / key present)
  setupInfo(setupCtx(), false).then(autoJoinGemini).catch(() => {});
  chromeInfo().catch(() => {});
  quota = new QuotaTracker();
  quota.on("changed", (q) => {
    win?.webContents.send("quota", q);
    // a fresh reading with room left ends a usage limit noted from a failed delegation
    const c = q.codex;
    if (c && Date.now() - c.at < 60_000 && [c.short, c.weekly].every((w) => !w || w.usedPercent < 100 || w.resetsAt <= Date.now())) clearLimit("codex");
  });
  quota.watchCodexAccount(() => clearLimit("codex"));
  runs.on("claudeQuota", (info) => quota.fromClaudeEvent(info));
  runs.on("workerDone", (who: string) => (who === "codex" ? quota.refreshCodex() : quota.refreshDeepseek()));
  quota.seedClaudeFromLogs(runs.list().slice(0, 10).map((r) => path.join(runs.runDir(r.id), "claude.jsonl")));
  quota.refreshCodex();
  quota.refreshDeepseek();
  setInterval(() => quota.refreshCodex(), 10 * 60 * 1000);
  projects.on("changed", (list) => win?.webContents.send("projectsChanged", list));
  watchBoards();
  updater = new Updater();
  updater.on("changed", (s) => {
    win?.webContents.send("update", s);
    // Test hook: MAO_UPDATE_SHOT=<png> captures the window once an update is ready.
    if (s.state === "ready" && process.env.MAO_UPDATE_SHOT) setTimeout(() => capture(process.env.MAO_UPDATE_SHOT!), 1500);
  });
  registerIpc();
  createWindow();
  setupTray({ win: () => win, runs: () => runs.list(), update: () => updater.status, installUpdate: () => updater.install() });
  watchForNotifications();
  updater.start();
  win!.webContents.once("did-finish-load", () => setTimeout(autorun, 800));
  // MAO_SMOKE=1 (CI): the window loaded and the preload API is there → print a line and quit (exit 1 on timeout).
  if (process.env.MAO_SMOKE) {
    const t = setTimeout(() => {
      console.log("[smoke] FAIL: the window did not load");
      app.exit(1);
    }, 90_000);
    win!.webContents.once("did-finish-load", async () => {
      const api = await win!.webContents.executeJavaScript("typeof window.mao").catch((e) => String(e));
      console.log(`[smoke] ${api === "object" ? "OK" : "FAIL"} v${app.getVersion()} ${process.platform}/${process.arch} api=${api} claude=${locateClaude() ?? "-"} bridge=${existsSync(BRIDGE)}`);
      clearTimeout(t);
      setTimeout(() => app.exit(api === "object" && existsSync(BRIDGE) ? 0 : 1), 500);
    });
  }
});

/** Tray icon / menu follow the runs and updates; Windows notifications when the user is away. */
function watchForNotifications() {
  const last = new Map<string, string>(runs.list().map((r) => [r.id, r.status]));
  runs.on("runs", (list: { id: string; title: string; status: string }[]) => {
    for (const r of list) {
      const was = last.get(r.id);
      last.set(r.id, r.status);
      if (was !== "running" || r.status === "running") continue;
      if (r.status === "done") notifyAway("任务完成", `「${r.title}」已完成，点这里查看结果。`, r.id);
      else if (r.status === "failed") notifyAway("任务失败", `「${r.title}」没能完成，点这里查看原因。`, r.id);
    }
    refreshTray();
  });
  // DeepSeek needs the sandbox grant (a button in the conversation).
  runs.on("event", (id: string, ev: { k: string; who?: string; error?: string }) => {
    if (ev.k === "delegate_result" && ev.who === "deepseek" && /SANDBOX_ACL/.test(ev.error ?? "")) {
      const t = runs.list().find((r) => r.id === id)?.title ?? "";
      notifyAway("DeepSeek 需要授权", `「${t}」：需要点「授予 DeepSeek 沙箱权限」才能在项目文件夹里跑命令。`, id);
    }
  });
  // An agent needs the user to log in.
  const authWas: Record<string, string> = {};
  auth.on("changed", (a: Record<string, { state: string }>) => {
    for (const [id, s] of Object.entries(a)) {
      if (s.state === "needed" && authWas[id] !== "needed") {
        const name = id === "claude" ? "Claude" : id === "codex" ? "Codex" : (agents.get(id)?.name ?? id);
        notifyAway(`${name} 需要登录`, "有任务在等它登录，点这里打开窗口完成登录。");
      }
      authWas[id] = s.state;
    }
  });
  updater.on("changed", (s: { state: string; version?: string }) => {
    refreshTray();
    if (s.state === "ready" && process.platform !== "darwin") notifyAway("新版本已下载", `v${s.version} 已准备好：右键托盘图标选「重启并更新」，或下次退出时自动安装。`);
    if (s.state === "available") notifyAway("有新版本", `v${s.version} 已发布：点菜单栏图标 →「下载新版本」，下载后拖进「应用程序」替换旧版。`);
    if (s.state === "ready" && process.platform === "darwin") notifyAway("新版本已下载", `v${s.version} 已准备好：点窗口上方的「立即重启」完成更新，或下次退出时自动安装。`);
  });
}

// will-quit: after before-quit was not cancelled (the tray may ask first while tasks run).
app.on("will-quit", () => {
  runs?.stopAll();
  auth?.stopAll();
});
app.on("window-all-closed", () => app.quit());
