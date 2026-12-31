import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, nativeTheme, net, protocol, powerSaveBlocker, shell, systemPreferences } from "electron";
import { macPrivacyUrl, readMacPermissions } from "./macPermissions";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import type { ActionCommand, ActionView } from "../shared/actions";
import { resumeMessage } from "./resume";
import { clearAccountLimits, clearLimit, clearRecoveredBalance, earliestBack, memberState, noteDelegationError, noteDelegationOk, quotaLeft, delegationStatus, type StatusSources } from "./memberstatus";
import { affectedTasks, causeOf, NoticeBatch, NoticeGate } from "../shared/actions";
import type { RunEvent } from "../shared/types";
import { glmEfforts, glmPackModel, glmRoutes } from "../shared/glm";
import { catalogEfforts, validateModelOptions } from "../shared/models";
import { agyCatalog, deepseekCatalog, dshProfile, dshProfileCommand, fetchApiModels, listedEfforts, OFFICIAL, OFFICIAL_PROVIDERS } from "./modelCatalog";
import { DEEPSEEK_MODEL, deepseekApi } from "../../../../packages/bridge/src/deepseek";
import { readClaudeModelLabels } from "./claudeModels";
import { ApiChecks } from "./apiChecks";
import { needsApiKey } from "../shared/apiBuiltins";
import { allGroups, resolveGroup, savedGroup, leadChoices, managedGroup } from "../shared/groups";
import { getPresets, migrateCustomGroup, migrateProjectGroups, orderPresets, presetEvents, savePreset, setDefaultPreset } from "./grouppresets";
import { checkPath, cleanGrants } from "./grants";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { existsSync, mkdirSync, statSync, writeFileSync, promises as fsp } from "node:fs";
import { readBoard } from "../../../../packages/bridge/src/board";
import path from "node:path";
import { redactText } from "../shared/redact";
import { agyCachedLogin, agyLoggingIn, agyModels, agyStatus, isAntigravity, openAgyLogin, forgetAgyStatus, updateAgyIfDue } from "./antigravity";
import { deepseekKey, freshUserEnv, locateAgy, locateCodex, locateDsh, killTree, loginShellEnv, managedClaude, managedCodex, managedModules, quietAgyUpdater, resetLocateCache, useManagedPath } from "../../../../packages/bridge/src/locate";
import { applyKeys, keyEvents, keyInfo, setKey } from "./apikeys";
import { NPM_PKG, ToolInstaller } from "./tools";
import { newerVersion } from "./npmPackage";
import { onceADay } from "./daily";
import { browserMode, forgetVersions, setupInfo } from "./setup";
import { chromeConnected, chromeInfo } from "./chrome";
import { installGitHooks } from "./attribution";
import type { AgentModelList, Attachment, BlobPart, CodexModel, EnvStatus, MacPrivacyPane, RunOptions } from "../shared/types";
import { cleanStaging, hasPendingUploads, imagePath, preview, stageBlob, stageFiles } from "./attachments";
import { installEditContextMenu } from "./editContextMenu";
import { openFileLink } from "./fileLinks";
import { windowsAppId, windowsIcon } from "./windowsIcon";

// macOS: an app started from Finder has a minimal PATH and no shell variables (API keys): load the login shell's.
loginShellEnv();
// Keep the installed app grouped with its NSIS shortcuts. Development runs
// use electron.exe and must not share its pinned icon or relaunch command.
const appId = app.isPackaged ? windowsAppId : windowsAppId + ".dev";
if (process.platform === "win32") app.setAppUserModelId(appId);
import { APP_NAME, BRIDGE, DATA, DEFAULT_WORKDIR, PACKAGED, ROOT, RUNS, USER_DIR, boardPath, locateClaude, migrateRepoData, resetClaudeCache } from "./paths";
import { takeOverOldKeys } from "./secretstore";
import { RunManager } from "./runs";
import { ProjectStore } from "./projects";
import { ProjectTransfer, type TransferContext } from "./transfer";
import { DeviceHandoffs } from "./handoffs";
import { QuotaTracker, shownRefreshMinutes } from "./quota";
import { profileIsGuest } from "./profileStorage";
import { AuthManager } from "./auth";
import { AgentStore } from "./agents";
import { Accounts } from "./accounts";
import type { SyncChoice } from "../shared/account";
import { callOpenAi, setStatusProvider, startAppServer } from "./appserver";
import { ComputerController } from "./computerController";
import { createDesktopDriver } from "./computerNative";
import { edgeEvent } from "./history";
import { geminiBackground, loadSettings, saveSettings, settingsEvents } from "./settings";
import { Updater } from "./updater";
import { IdleUpdate } from "./idleUpdate";
import { CoordinationRuntime } from "./coordinationRuntime";
import * as coordinationGit from "./coordinationGit";
import { currentBundle } from "./macupdate";
import { applyLoginHomes, prepareLoginHome } from "./loginHomes";
import { applyAgentPaths, refreshAgentPaths, detectAgentPath, diagnostics, testAgentPath } from "./agentpaths";
import { markQuitting, trayTest, notifyAway, onWindowClose, refreshTray, requestQuit, requestUpdate, setupTray, showWindow, updateTray } from "./tray";
// One instance per data folder: opening the shortcut again shows the window that is already running (maybe in the tray).
if (!app.requestSingleInstanceLock()) app.exit(0);
app.on("second-instance", () => showWindow());

let updater: Updater;
let coordination: CoordinationRuntime;
let idleUpdate: IdleUpdate;
function updateView() {
  return { ...updater.status, protected: idleUpdate.holds(updater.status.version) };
}
function checkInstalling() {
  if (idleUpdate?.installing) throw new Error("正在安装已验证的更新，请等待工作室重新启动");
}
const macPermissions = process.platform === "darwin" ? () => readMacPermissions(systemPreferences) : undefined;
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import os from "node:os";
import { extractAnswer, fillArgs, type AgentDef } from "../../../../packages/bridge/src/registry";
import type { AgentTestResult, Permission, Settings, WorkGroup } from "../shared/types";
import { PERMISSIONS } from "../shared/types";

let win: BrowserWindow | null = null;
let runs: RunManager;
let projects: ProjectStore;
let transfer: ProjectTransfer;
let handoffs: DeviceHandoffs;
const importedNotes = new Map<string, number>();
let quota: QuotaTracker;
let auth: AuthManager;
let agents: AgentStore;
let accounts: Accounts;
let installer: ToolInstaller;
const setupCtx = () => ({ auth, installer, agents: () => agents.all() });
const osUser = () => {
  try {
    return os.userInfo().username;
  } catch {
    return path.basename(os.homedir());
  }
};
/**
 * While any lead is working, keep the computer from going to sleep on its own (a sleeping Mac / PC suspends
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
    if (win && !win.isDestroyed()) setupInfo(setupCtx(), false).then((s) => (agents.refreshGemini(), win?.webContents.send("setup", s))).catch(() => {});
  }, 300);
};
/** A program was installed / a key changed: look again everywhere. */
const envChangedAll = () => {
  refreshAgentPaths();
  forgetVersions();
  resetModelCaches();
  auth.recheckInstalled();
  win?.webContents.send("envChanged");
  pushSetup();
};

/** Installs in the background: these jobs are not shown. */
const quietInstaller = new ToolInstaller();
/**
 * Claude Code only offers the models its version knows, and OpenAI lists a new model only for a recent enough Codex.
 * Neither updates itself when the studio runs it, so the copies the studio installed are updated here, at most once a day.
 */
async function updateOwnTools(idle: () => boolean) {
  for (const id of ["claude", "codex"] as const) {
    const own = id === "claude" ? managedClaude() : managedCodex();
    if (!own || own !== (id === "claude" ? locateClaude() : safe(locateCodex)) || installer.running(id)) continue;
    const version = safe(() => JSON.parse(readFileSync(path.join(managedModules(), NPM_PKG[id], "package.json"), "utf8")).version);
    if (!(await newerVersion(NPM_PKG[id], version)) || !onceADay(path.join(DATA, id + "-update.txt"))) continue;
    const ok = await quietInstaller.install(id, async () => {
      while (!idle()) await sleep(5000);
    });
    if (ok) envChangedAll();
    else console.error(`[${id}] update failed`, quietInstaller.jobs[id]?.error);
  }
}

const safe = <T>(f: () => T): T | null => {
  try {
    return f();
  } catch {
    return null;
  }
};

/** DeepSeek works through its API, unless this device uses the user's own Harness. */
const ownHarness = () => loadSettings().deepseekHarness === true;
const running = (a: AgentDef) => (ownHarness() ? a : deepseekApi(a));

function envStatus(): EnvStatus {
  return {
    claude: locateClaude(),
    codex: safe(locateCodex),
    dsh: safe(locateDsh),
    deepseekHarness: ownHarness(),
    deepseekKey: !!safe(deepseekKey), // only a boolean ever leaves this function
    bridgeBuilt: existsSync(BRIDGE),
    root: ROOT,
    agents: Object.fromEntries((agents?.all() ?? []).filter((a) => a.type !== "builtin").map((a) => [a.id, agentUnavailable(a)])),
  };
}

/** "" when a registry agent looks usable, otherwise a short reason. */
function agentUnavailable(a: AgentDef): string {
  if (needsApiKey(a)) return "缺少 API Key";
  if (!a.enabled) return "已停用";
  if (a.type === "cli") {
    const exe = a.cli?.exe ?? "";
    if (!exe) return "没有设置可执行文件";
    if (/[\\/]/.test(exe) && !existsSync(exe)) return a.builtin === "gemini" ? "Antigravity CLI 未安装" : "找不到可执行文件";
    return "";
  }
  if (a.type === "openai") return a.openai?.baseUrl ? "" : "没有设置接口地址";
  return "";
}

// Device-local checks survive settings sync and are scoped to the active account.
let checks: ApiChecks | undefined;
function apiChecks() {
  const file = path.join(accounts.localDirectory, "api-checks.json");
  if (checks?.file !== file) checks = new ApiChecks(file);
  return checks;
}

/** "测试连接": run a tiny prompt through the agent. */
async function testAgent(def: AgentDef, apiKey?: string | null): Promise<AgentTestResult> {
  const prompt = "This is a connection test. Reply with exactly: OK";
  if (def.builtin === "deepseek") {
    const key = safe(deepseekKey);
    if (!key) return { ok: false, text: "", error: "缺少 API Key", durationSec: 0 };
    const { ok, text, error, durationSec } = await callOpenAi(deepseekApi(def), key, prompt, 120, undefined, { retries: 0 });
    return { ok, text, error, durationSec };
  }
  if (def.type === "openai") {
    const key = apiKey === undefined ? agents.keyForEndpoint(def.id, def.openai?.baseUrl) : apiKey;
    const history = apiChecks();
    const r = await callOpenAi({ ...def, openai: { baseUrl: def.openai?.baseUrl ?? "", model: def.openai?.model ?? "" } }, key, prompt, 120, undefined, { retries: 0 });
    if (history === checks && !profileIsGuest()) history.record(def, key, r.ok);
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

// Reuse catalogs from settings and the model picker. Starting a turn must not
// launch another CLI or call a remote API to decide whether to inherit effort.
// Editing an endpoint or executable replaces its configuration object.
const memberCatalogs = new WeakMap<object, AgentModelList>();

/** Model choices for 设置 → 智能体 → 默认模型. API agents are asked (GET /models, with the stored key). */
async function agentModels(id: string, fresh = false): Promise<AgentModelList> {
  const a = agents.get(id);
  if (!a) return { models: [] };
  if (a.builtin === "deepseek") {
    const key = a.enabled && !profileIsGuest() && process.env.MAO_DEMO_MODE !== "1" ? safe(deepseekKey) : undefined;
    if (!ownHarness()) return deepseekCatalog(OFFICIAL, key ?? undefined);
    if (fresh) resetLocateCache();
    const profile = await readDshProfile(fresh);
    return deepseekCatalog(profile, key ?? undefined);
  }
  if (isAntigravity(a)) {
    const s = await agyModels(fresh);
    return s?.ok ? agyCatalog(s.models) : { models: [], error: s ? "无法读取 Antigravity 模型，请检查网络和登录状态" : "未找到 Antigravity CLI" };
  }
  if (a.type === "openai" && a.openai?.baseUrl && a.enabled && !needsApiKey(a) && !profileIsGuest() && process.env.MAO_DEMO_MODE !== "1") {
    return apiChecks().check(a, agents.keyForEndpoint(id, a.openai.baseUrl), fresh);
  }
  return { models: [] };
}

/** Ready-made agent definitions for 设置 → 智能体 → 添加智能体. The avatar is a bundled image (renderer side). */
function agentPresets(): { key: string; label: string; note: string; def: AgentDef | null }[] {
  // Gemini is built in (设置 → 智能体 → Gemini), not a template
  return otherPresets();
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
        role: "本机运行的免费模型（DeepSeek V4.1-Flash 量化版，通过 OpenAI 兼容接口）：适合写文档、注释、简单函数和第二意见评审；速度较慢。",
        canEdit: false,
        canRun: false,
        enabled: true,
        openai: { baseUrl: "http://127.0.0.1:18141/v1", model: "deepseek-v4.1-flash" },
      },
    },
  ];
}

let dshDefault: string | undefined;
let dshProbe: { exe: string; at: number; read: Promise<ReturnType<typeof dshProfile>> } | undefined;

async function readDshProfile(fresh = false) {
  const exe = safe(locateDsh);
  if (!exe) return;
  if (!fresh && dshProbe?.exe === exe && Date.now() - dshProbe.at < 60_000) return dshProbe.read;
  const scratch = mkdtempSync(path.join(os.tmpdir(), "studio-dsh-probe-"));
  const { file, args, windowsVerbatimArguments } = dshProfileCommand(exe);
  const options = { cwd: scratch, windowsHide: true, timeout: 10_000, windowsVerbatimArguments };
  const read = new Promise<ReturnType<typeof dshProfile>>(resolve => {
    execFile(file, args, options, (err, out) => resolve(err ? undefined : dshProfile(out))).stdin?.end();
  }).finally(() => {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  dshProbe = { exe, read, at: Date.now() };
  const result = await read;
  if (dshProbe?.read === read) dshDefault = result?.model;
  return result;
}

/** Once per device: a Harness that was set up for another provider keeps doing the work. The official one has nothing to add. */
async function chooseEngine() {
  const unset = () => !profileIsGuest() && loadSettings().deepseekHarness === undefined;
  if (!unset() && !ownHarness()) return;
  const profile = await readDshProfile();
  if (!profile || !unset()) return;
  const own = !OFFICIAL_PROVIDERS.includes(profile.provider);
  saveSettings({ deepseekHarness: own });
  // The model it used so far came from there.
  if (!own && profile.model !== DEEPSEEK_MODEL && !agents.get("deepseek")?.defaultModel) agents.setDefaults("deepseek", profile.model);
}

let modelsCache: CodexModel[] | null = null;
let codexCheckedAt = 0;
let pendingCodex: Promise<CodexModel[]> | undefined;
function resetModelCaches() {
  modelsCache = null;
  pendingCodex = undefined;
  dshProbe = undefined;
  dshDefault = undefined;
}

/** Codex's own model catalog (`codex debug models`), visible models only. */
function codexModels(fresh = false): Promise<CodexModel[]> {
  if (pendingCodex) return pendingCodex;
  if (!fresh && modelsCache && Date.now() - codexCheckedAt < 300_000) return Promise.resolve(modelsCache);
  if (fresh) resetLocateCache();
  const codex = safe(locateCodex);
  if (!codex) return Promise.resolve([]);
  const request = new Promise<CodexModel[]>((resolve) => {
    execFile(codex, ["debug", "models"], { windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 30000 }, (err, stdout) => {
      if (err) return resolve([]);
      try {
        const j = JSON.parse(stdout);
        const list: any[] = Array.isArray(j) ? j : (j.models ?? []);
        const visible = list
          .filter((m) => m.visibility === "list")
          .map((m) => ({
            slug: String(m.slug),
            name: String(m.display_name ?? m.slug),
            description: String(m.description ?? ""),
            defaultEffort: String(m.default_reasoning_level ?? ""),
            efforts: listedEfforts(m.supported_reasoning_levels),
          }));
        resolve(visible);
      } catch {
        resolve([]);
      }
    });
  }).then(list => {
    if (pendingCodex === request) {
      pendingCodex = undefined;
      if (list.length) {
        modelsCache = list;
        codexCheckedAt = Date.now();
      } else codexCheckedAt = 0;
    }
    return list;
  });
  return pendingCodex = request;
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
  // The pages have one dark theme. The window material, title bar and menus follow it, also on a system in light mode.
  nativeTheme.themeSource = "dark";
  // 外观「液态玻璃」: macOS — native window material (vibrancy) under translucent layers, traffic lights inside the
  // window; Windows 11 — Mica. 「经典」 or older systems: opaque as before.
  const glass = loadSettings().appearance !== "classic";
  const mac = process.platform === "darwin";
  const material: Partial<Electron.BrowserWindowConstructorOptions> = !glass
    ? {}
    : mac
      ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 19, y: 23 }, vibrancy: "under-window", visualEffectState: "active", backgroundColor: "#00000000" }
      : process.platform === "win32"
        ? { backgroundMaterial: "mica", backgroundColor: "#00000000" }
        : {};
  const icon = process.platform === "win32" ? windowsIcon(app, shell, APP_NAME) : path.join(app.getAppPath(), "build", "icon.png");
  win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1100,
    minHeight: 640,
    backgroundColor: "#0f1115",
    ...material,
    title: APP_NAME,
    show: process.platform !== "win32",
    icon,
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
  // Window title shows the running build, e.g. "Starweave Studio v1.0.1" (or "… 开发版").
  const title = `${APP_NAME} v${app.getVersion()}${PACKAGED ? "" : " 开发版"}`;
  win.setTitle(title);
  if (process.platform === "win32") {
    // Explorer needs a real file outside app.asar for the taskbar group.
    // Set the complete pinning metadata before the first visible frame.
    win.setAppDetails({
      appId,
      appIconPath: icon,
      appIconIndex: 0,
      relaunchCommand: PACKAGED ? `"${process.execPath}"` : `"${process.execPath}" "${app.getAppPath()}"`,
      relaunchDisplayName: PACKAGED ? APP_NAME : APP_NAME + " 开发版",
    });
    win.show();
  }
  win.on("page-title-updated", (e) => e.preventDefault());
  // X hides to the tray (设置 → 关闭窗口时最小化到托盘); Ctrl+Q quits for real.
  win.on("close", (e) => onWindowClose(e));
  // Late account and project notifications must not target a destroyed webContents.
  const window = win;
  window.webContents.once("destroyed", () => { if (win === window) win = null; });
  win.on("session-end", markQuitting); // Windows is logging off / shutting down
  installEditContextMenu(win);
  win.webContents.on("before-input-event", (e, i) => {
    // (macOS: ⌘Q comes from the app menu and goes through before-quit)
    if (process.platform === "win32" && i.type === "keyDown" && i.control && !i.alt && !i.shift && i.key.toLowerCase() === "q") {
      e.preventDefault();
      requestQuit();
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
  ipcMain.handle("getHandoffs", (_e, force) => force === true ? handoffs.refresh() : handoffs.get());
  ipcMain.handle("shareProject", (_e, id) => handoffs.share(String(id)));
  ipcMain.handle("forgetProject", (_e, id, revision) => handoffs.forget(String(id), revision));
  ipcMain.handle("previewHandoff", (_e, id, peer) => handoffs.previewSend(String(id), String(peer)));
  ipcMain.handle("sendHandoff", (_e, id, peer, files, selected) => handoffs.send(String(id), String(peer), files === true, selected));
  ipcMain.handle("planHandoff", (_e, id, folder) => handoffs.plan(String(id), folder ? String(folder) : undefined));
  ipcMain.handle("acceptHandoff", (_e, id, folder, group) => handoffs.accept(String(id), String(folder ?? ""), group ? String(group) : undefined));
  ipcMain.handle("cancelHandoff", (_e, id) => handoffs.cancel(id ? String(id) : undefined));
  ipcMain.handle("getAccount", () => accounts.status());
  ipcMain.handle("requestAccountEmail", (_e, email: string) => accounts.requestEmail(String(email ?? "")));
  ipcMain.handle("loginAccountEmail", (_e, challenge: string, code: string, migrate: boolean) => accounts.loginEmail(String(challenge ?? ""), String(code ?? ""), migrate === true));
  ipcMain.handle("loginAccountGoogle", (_e, migrate: boolean) => accounts.loginGoogle(migrate === true));
  ipcMain.handle("cancelAccountLogin", () => accounts.cancelLogin());
  ipcMain.handle("syncAccount", (_e, choice?: SyncChoice) => accounts.sync(choice));
  ipcMain.handle("renameAccountDevice", (_e, name) => accounts.renameDevice(name));
  ipcMain.handle("copyAccountSettings", (_e, copy) => accounts.copySettings(copy));
  ipcMain.handle("updateAccountIdentity", (_e, patch) => accounts.updateIdentity(patch));
  ipcMain.handle("logoutAccount", (_e, discard?: boolean) => accounts.logout(discard === true));
  ipcMain.handle("accountDevices", () => accounts.devices());
  ipcMain.handle("revokeAccountDevices", (_e, id: string) => accounts.revokeDevices(String(id ?? "")));
  ipcMain.handle("deleteAccount", (_e, email: string) => accounts.deleteAccount(String(email ?? "")));

  // fresh = 「重新检测」: look for the programs again (one may have been installed since)
  ipcMain.handle("status", (_e, fresh?: boolean) => {
    if (fresh) {
      refreshAgentPaths();
      forgetVersions();
      auth.recheckInstalled();
      forgetAgyStatus(); // 「重新检测」 asks agy again even within the (long, on Windows) cache time
    }
    return envStatus();
  });
  ipcMain.handle("defaultWorkdir", () => projects.defaultWorkdir());
  ipcMain.handle("setDefaultWorkdir", (_e, folder: string) => projects.setDefaultWorkdir(folder));
  ipcMain.handle("pickDir", async (_e, current?: string) => {
    let defaultPath = current;
    if (!defaultPath) {
      try { defaultPath = projects.defaultWorkdir(); } catch { /* Allow repairing the setting. */ }
    }
    const r = await dialog.showOpenDialog(win!, {
      title: "选择工作目录",
      defaultPath,
      properties: ["openDirectory", "createDirectory"],
    });
    return r.canceled ? null : r.filePaths[0] ?? null;
  });
  ipcMain.handle("listRuns", () => runs.list());
  ipcMain.handle("listCoordination", () => coordination.list());
  ipcMain.handle("coordinate", (_e, projectId, command) => {
    accounts.requireWorkspace();
    checkInstalling();
    if (command?.action === "setup" && command.options) {
      const { permission, claudeModel, claudeEffort, codexModel, codexEffort, agentModels, groupId } = cleanOptions(command.options);
      command = { ...command, options: { permission, claudeModel, claudeEffort, codexModel, codexEffort, agentModels, groupId } };
    }
    return coordination.command(projectId,command);
  });
  ipcMain.handle("listActions", (_e, view?: ActionView) => accounts.status().mode === "guest"
    ? [] : runs.listActions(new Set(projects.list().map(p => p.id)), undefined, view));
  ipcMain.handle("handleAction", (_e, id: string, key: string, command: ActionCommand, ticket?: string) => {
    accounts.requireWorkspace();
    const run = runs.list().find(r => r.id === id);
    if (!run || (run.projectId && !projects.list().some(p => p.id === run.projectId))) throw new Error("原项目已移除");
    checkInstalling();
    return runs.handleAction(id, key, command, ticket);
  });
  ipcMain.handle("getRun", async (_e, id: string, before?: number) => {
    if (!runs.meta(id)) return null;
    const page = await runs.historyPage(id, before);
    const meta = runs.meta(id);
    return meta ? { meta, ...page } : null;
  });
  ipcMain.handle("getWork", (_e, id: string, before: number) => (runs.meta(id) ? runs.workBefore(id, before) : []));
  ipcMain.handle("listProjects", () => projects.list());
  const transferReady = () => { accounts.requireWorkspace(); checkInstalling(); };
  ipcMain.handle("cancelTransfer", () => transfer.cancel());
  ipcMain.handle("projectFolders", async () => Object.fromEntries(await Promise.all(projects.list().map(async p =>
    [p.id, await fsp.stat(p.folder).then(s => s.isDirectory(), () => false)]))));
  ipcMain.handle("folderChoices", (_e, id, folder) => {
    transferReady();
    return transfer.folderChoices(String(id), String(folder ?? ""));
  });
  ipcMain.handle("relocateProject", (_e, id, choice) => {
    transferReady();
    return transfer.relocate(String(id), { folder: String(choice?.folder ?? ""), copy: choice?.copy === true });
  });
  ipcMain.handle("listAgents", () => agents.all());
  ipcMain.handle("agentAvatars", () => Object.fromEntries(agents.all().map((a) => [a.id, agents.avatarDataUrl(a.id)]).filter(([, v]) => v)));
  ipcMain.handle("agentPresets", () => agentPresets());
  ipcMain.handle("getUpdate", updateView);
  ipcMain.handle("checkUpdate", async () => { await updater.check(); return updateView(); });
  ipcMain.handle("installUpdate", (_event, state, version) => requestUpdate(state, version));
  ipcMain.handle("saveAgent", (_e, def: AgentDef, apiKey?: string | null) => {
    accounts.requireWorkspace();
    const saved = agents.upsert(def, apiKey);
    if (!def.id && saved.type === "openai") checks?.saved(saved, apiKey ?? null);
    return saved;
  });
  ipcMain.handle("removeAgent", (_e, id: string) => { accounts.requireWorkspace(); return agents.remove(id); });
  ipcMain.handle("setAgentDefaults", (_e, id: string, model?: string | null, effort?: string | null, autoGlmPacks?: boolean) => {
    accounts.requireWorkspace();
    return agents.setDefaults(id, model == null ? null : String(model), effort == null ? null : String(effort), autoGlmPacks);
  });
  ipcMain.handle("agentModels", async (_e, id: string, fresh?: boolean) => {
    const agent = agents.get(id);
    const source = agent?.openai ?? agent?.cli;
    const catalog = await agentModels(id, !!fresh);
    if (source && catalog.efforts) memberCatalogs.set(source, catalog);
    return catalog;
  });
  // 添加/编辑智能体：用填好的地址和 Key（或已保存的 Key）检测可用模型
  ipcMain.handle("probeModels", (_e, baseUrl: string, apiKey?: string | null, id?: string) => {
    const key = apiKey === undefined ? agents.keyForEndpoint(id, baseUrl) : apiKey;
    return fetchApiModels(String(baseUrl ?? ""), key);
  });
  ipcMain.handle("setAgentAvatar", (_e, id: string, png: string) => { accounts.requireWorkspace(); return agents.setAvatar(id, png); });
  ipcMain.handle("testAgent", (_e, def: AgentDef, apiKey?: string | null) => testAgent(def, apiKey));
  ipcMain.handle("chromeCheck", async () => {
    const c = locateClaude();
    return c ? chromeConnected(c, os.homedir()) : null;
  });
  ipcMain.handle("pickImage", async (_e, purpose?: "logo") => {
    const r = await dialog.showOpenDialog(win!, { title: purpose === "logo" ? "选择 Logo 图片" : "选择头像图片", properties: ["openFile"], filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp"] }] });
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
  ipcMain.handle("setupInfo", async (_e, v?: boolean, ask?: boolean) => {
    // ask = the user pressed 重新检测: run agy even when background agy runs are off
    const s = await setupInfo(setupCtx(), !!v, !!ask || geminiBackground());
    agents.refreshGemini();
    return s;
  });
  ipcMain.handle("installTool", async (_e, id: string) => {
    if (!["claude", "codex", "agy", "browser", "node"].includes(id)) throw new Error("这个程序不能自动安装");
    if (id === "claude" || id === "codex") {
      refreshAgentPaths();
      const exe = id === "claude" ? locateClaude() : safe(locateCodex);
      const managed = id === "claude" ? managedClaude() : managedCodex();
      // The studio never changes a program it did not install. Its own Claude Code can be added next to one that
      // was found on this computer and is used from then on, but not instead of a path the user chose.
      if (exe && exe !== managed && id === "codex") throw new Error("外部程序请在原安装位置更新");
      if (exe && exe !== managed && process.env.CLAUDE_PATH) throw new Error("「程序路径」指定了这份 Claude Code，请在原安装位置更新，或清空该路径后重试");
      if (runs.activity()[id] > 0 || auth.info[id].state === "logging_in") throw new Error("智能体正在工作或登录，请稍后再更新");
    }
    if (id === "agy" && (runs.activity().gemini > 0 || agyLoggingIn())) throw new Error("Gemini 正在工作或登录，请稍后再更新");
    const ok = await installer.install(id as any);
    if (id === "agy") forgetAgyStatus();
    envChangedAll();
    return ok;
  });
  ipcMain.handle("cancelInstall", (_e, id: string) => installer.cancel(id as any));
  ipcMain.handle("loginAction", async (_e, id: string, action: string) => {
    accounts.requireWorkspace();
    if (id !== "claude" && id !== "codex") throw new Error("未知的智能体");
    if (action === "logout") await auth.logout(id);
    else await auth.login(id, action === "relogin");
    pushSetup();
  });
  ipcMain.handle("setOwnLogin", async (_e, id: string, on: boolean) => {
    accounts.requireWorkspace();
    if (id !== "claude" && id !== "codex") throw new Error("未知的智能体");
    const before = loadSettings();
    if (!!before.ownLogins?.[id] === !!on) return;
    // a running conversation, its members and an open login page keep the sign-in they started with
    if (runs.list().some((r) => r.status === "running")) throw new Error("有对话正在运行，请等它结束后再切换");
    if (auth.info[id].state === "logging_in") throw new Error("正在登录，请先完成或取消");
    const ownLogins = { ...before.ownLogins, [id]: !!on };
    if (on) prepareLoginHome(id); // when this fails, nothing is switched
    applyLoginHomes(saveSettings({ ownLogins }));
    clearLimit(id);
    resetModelCaches();
    quota.loginChanged(id);
    await auth.homeChanged(id);
    pushSetup();
    win?.webContents.send("envChanged");
  });
  ipcMain.handle("setApiKey", (_e, id: string, key: string) => {
    if (id !== "deepseek") throw new Error("未知的 Key");
    accounts.requireWorkspace();
    setKey(id, String(key ?? ""));
    clearLimit(id);
    quota.forgetDeepseek();
    quota.refreshDeepseek();
    win?.webContents.send("envChanged");
    pushSetup();
  });
  // signing in (maybe as another Google account): read Gemini's quota again
  ipcMain.handle("agyLogin", () => openAgyLogin((signedIn) => {
    pushSetup();
    if (signedIn) quota.refreshGemini();
    else if (geminiBackground()) quota.refreshIfStale("gemini", 20_000);
  }));
  ipcMain.handle("openLink", (_e, url: string) => {
    const u = String(url ?? "");
    if (/^(https?:\/\/|mailto:)\S+$/i.test(u)) shell.openExternal(u);
  });
  ipcMain.handle("openFileLink", (_e, id: string, target: string) => openFileLink(String(target ?? ""), runs.meta(id)?.workdir ?? os.homedir(), shell));
  ipcMain.handle("openExternal", (_e, url: string) => {
    if (/^https:\/\/[\w.-]+(\/\S*)?$/.test(String(url))) shell.openExternal(String(url));
  });
  ipcMain.handle("getSettings", () => loadSettings());
  ipcMain.handle("efficiency", (_e, filter) => {
    accounts.requireWorkspace();
    return runs.efficiency(projects.list(), filter ?? {});
  });
  ipcMain.handle("setProjectBudget", (_e, id: string, tokens: number) => {
    accounts.requireWorkspace();
    if (!projects.list().some(p => p.id === id) || !Number.isSafeInteger(tokens) || tokens < 0)
      throw new Error("项目或预算无效");
    const budgets = { ...loadSettings().projectTokenBudgets };
    if (tokens) budgets[id] = tokens;
    else delete budgets[id];
    saveSettings({ projectTokenBudgets: budgets });
  });
  ipcMain.handle("saveSettings", (_e, s: Partial<Settings>) => {
    accounts.requireWorkspace();
    // 工作组预设 have their own calls: a settings form holding an older copy must not write them back
    if (s && typeof s === "object") for (const k of ["groupPresets", "defaultGroupId", "defaultMemberOrder", "defaultGroup", "ownLogins", "projectTokenBudgets"] as const) delete (s as any)[k];
    const programs = (x: Settings) => JSON.stringify([x.agentPaths ?? {}, x.deepseekHarness === true]);
    const before = programs(loadSettings());
    const next = saveSettings(s);
    if (Object.hasOwn(s, "claudeProfile")) win?.webContents.send("agentsChanged", agents.all());
    if ("keepAwake" in s) keepAwake(Object.values(runs.activity()).some((count) => count > 0));
    if (s && "geminiBackground" in s && geminiBackground()) quota.refreshGemini();
    if (programs(next) !== before) {
      applyAgentPaths(next);
      resetModelCaches();
      void chooseEngine().catch(() => {});
      auth.recheckInstalled();
      pushSetup();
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
  ipcMain.handle("appInfo", () => ({
    version: app.getVersion(), packaged: PACKAGED, userDir: USER_DIR, dataDir: DATA, runsDir: RUNS,
    resDir: PACKAGED ? process.resourcesPath : ROOT, electron: process.versions.electron, home: os.homedir(), user: osUser(),
    ...(macPermissions ? { macBundle: currentBundle() } : {}),
  }));
  if (macPermissions) {
    ipcMain.handle("macPermissions", macPermissions);
    ipcMain.handle("openMacPrivacy", (_e, pane: MacPrivacyPane) => shell.openExternal(macPrivacyUrl(pane)));
  }
  ipcMain.handle("refreshBalance", () => Promise.all([quota.refreshDeepseek(), geminiBackground() ? quota.refreshGemini() : undefined]));
  ipcMain.handle("refreshQuota", async (_e, ids: string[]) => {
    const group = agents.all().filter(a => a.enabled && ids.includes(a.id));
    // A manual refresh can run agy even with background checks off.
    await Promise.all([
      ids.includes("claude") && quota.refreshClaude(),
      group.some(a => a.builtin === "codex") && quota.refreshCodex(),
      group.some(a => a.builtin === "deepseek") && quota.refreshDeepseek(),
      group.some(isAntigravity) && quota.refreshGemini(),
      quota.refreshApiBalances(ids),
    ]);
  });
  ipcMain.handle("refreshGemini", () => quota.refreshGemini());
  ipcMain.handle("getBoard", (_e, pid: string) => readBoard(boardPath(pid)));
  ipcMain.handle("getActivity", () => runs.activity());
  ipcMain.handle("getQuota", () => quota.q);
  ipcMain.handle("getAuth", () => auth.info);
  ipcMain.handle("authAction", (_e, agent: string, action: "reopen" | "cancel" | "retry") => {
    if (action === "reopen") auth.reopen(agent);
    else if (action === "cancel") auth.cancel(agent);
    else if (action === "retry") auth.retry(agent);
  });
  ipcMain.handle("createProject", (_e, name: string, folder?: string) => projects.create(name, folder));
  ipcMain.handle("quotaAction", (_e, id: string, ticket: string, command: "cancel" | "resume") => {
    checkInstalling();
    accounts.requireWorkspace();
    if (!runs.list().some(r => r.id === id)) throw new Error("对话已不存在");
    return runs.quotaAction(id, ticket, command);
  });
  ipcMain.handle("resumeRun", async (_e, id: string) => {
    accounts.requireWorkspace();
    const m = runs.meta(id);
    if (!m) throw new Error("没有这个对话");
    if (m.status === "interrupted" || (await runs.listActions()).some(a => a.runId === id && a.recoveryAt))
      throw new Error("这个对话有中断记录，请在「待处理」中校验文件后继续");
    if (!m.sessionId) throw new Error("这个对话还没有可继续的会话：请直接重新描述任务");
    const last = edgeEvent(path.join(runs.runDir(id), "events.jsonl"), "lastUser");
    return runs.send(id, resumeMessage(m, last ? [last] : []));
  });
  const checkExport = (id: string) => {
    if (runs.isTransferring(id)) throw new Error("项目正在转移或更改文件夹，请稍后重试");
  };
  ipcMain.handle("renameProject", (_e, id: string, name: string) => { checkExport(id); projects.rename(id, name); });
  ipcMain.handle("setProjectPermission", (_e, id: string, p: string) => {
    if (!PERMISSIONS.includes(p as Permission)) throw new Error("未知的权限模式");
    projects.setPermission(id, p as Permission);
  });
  // what Codex uses when the app passes no model / effort: its own config.toml (no secrets in these two keys)
  void chooseEngine().catch(() => {});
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
    out.deepseek = { model: ownHarness() ? dshDefault : DEEPSEEK_MODEL };
    return out;
  });
  // 工作组预设
  ipcMain.handle("getGroupPresets", () => getPresets());
  ipcMain.handle("saveGroupPreset", (_e, g: WorkGroup | null, del?: string) => { accounts.requireWorkspace(); return savePreset(g, del ? String(del) : undefined, projects, agents.all()); });
  ipcMain.handle("orderGroupPresets", (_e, ids: unknown) => orderPresets(Array.isArray(ids) ? ids.map(String) : []));
  ipcMain.handle("setDefaultGroup", (_e, id: string) => setDefaultPreset(String(id ?? "")));
  ipcMain.handle("setProjectRules", (_e, id: string, rules: unknown, on: boolean) => {
    const r = cleanRules(rules);
    if (r) projects.setAllowRules(id, r, !!on);
  });
  ipcMain.handle("removeProject", (_e, id: string) => { checkExport(id); projects.remove(id); });
  ipcMain.handle("startRun", (_e, task: string, projectId: string, options?: Partial<RunOptions>, attachments?: Attachment[]) => {
    accounts.requireWorkspace();
    checkInstalling();
    if (!task?.trim() && !attachments?.length) throw new Error("任务不能为空");
    task = String(task ?? "");
    const project = projects.get(projectId);
    if (!project || project.removed) throw new Error("请先选择一个项目");
    if (!existsSync(project.folder)) throw new Error(`项目文件夹不存在：${project.folder}。如果已经挪走，请在「控制中心 → 项目文件夹」重新指定。`);
    const workdir = project.folder;
    const opts = cleanOptions(options);
    const group = savedGroup(getPresets(), opts.groupId, agents.all());
    if (!group) throw new Error("请先创建并选择工作组，草稿已保留");
    const { lead } = group;
    if (lead === "claude" && !locateClaude())
      throw new Error(
        process.platform === "win32"
          ? "找不到 Claude Code（claude.exe），无法开始。可以在「设置 → 智能体 → Claude Code → 程序路径」里指定它的位置。"
          : "找不到 Claude Code（claude），无法开始。可以在「设置 → 智能体 → Claude Code → 程序路径」里指定它的位置。",
      );
    if (!existsSync(BRIDGE)) throw new Error("bridge 还没编译，请先点上方提示里的「编译 bridge」。");
    return runs.start(task.trim(), workdir, project.id, opts, Array.isArray(attachments) ? attachments : []);
  });
  ipcMain.handle("renameRun", (_e, id: string, title: string) => runs.rename(String(id), String(title ?? "")));
  ipcMain.handle("retitleRun", (_e, id: string) => runs.retitle(String(id)));
  ipcMain.handle("archiveRun", async (_e, id: string, on: boolean) => {
    // Reading an old conversation needs no folder. Sending to it tries again and reports the reason.
    if (!on) await coordination.restoreTree(runs.meta(String(id))).catch((e) => console.warn("[coordination]", e));
    runs.archive(String(id), !!on);
  });
  ipcMain.handle("setRunOptions", (_e, id: string, o: Partial<RunOptions>) => runs.setOptions(id, cleanOptions(o)));
  ipcMain.handle("stageFiles", (_e, paths: string[]) => idleUpdate.prepare(() => stageFiles(Array.isArray(paths) ? paths.map(String) : [])));
  ipcMain.handle("stageBlob", (_e, name: string, mime: string, data: Uint8Array, part?: BlobPart) =>
    idleUpdate.prepare(() => stageBlob(String(name ?? ""), String(mime ?? ""), data, part)));
  ipcMain.handle("pickAttachments", () => idleUpdate.prepare(async () => {
    const r = await dialog.showOpenDialog(win!, { title: "选择要附加的文件", properties: ["openFile", "multiSelections"] });
    return r.canceled || updater.quitting ? { files: [], errors: [] } : stageFiles(r.filePaths);
  }));
  ipcMain.handle("attachmentPreview", (_e, p: string) => preview(p, (file, size) => nativeImage.createThumbnailFromPath(file, size)));
  ipcMain.handle("pickPaths", (_e, kind: string) => idleUpdate.prepare(async () => {
    const r = await dialog.showOpenDialog(win!, {
      title: kind === "file" ? "选择要交给智能体的文件（原地访问，不复制）" : "选择要交给智能体的文件夹（原地访问，不复制）",
      properties: [kind === "file" ? "openFile" : "openDirectory", "multiSelections"],
    });
    return r.canceled ? [] : r.filePaths.map(checkPath);
  }));
  ipcMain.handle("checkPath", (_e, p: string) => checkPath(String(p ?? "")));
  ipcMain.handle("openRunLogs", (_e, id: string) => {
    const d = runs.runDir(id);
    if (existsSync(d)) shell.openPath(d);
  });
  ipcMain.handle("claudeModelLabels", (_e, fresh?: boolean) => {
    if (fresh) resetClaudeCache();
    const exe = safe(locateClaude);
    return exe && !profileIsGuest() ? readClaudeModelLabels(exe) : {};
  });
  ipcMain.handle("codexModels", (_e, fresh?: boolean) => codexModels(!!fresh));
  ipcMain.handle("buildBridge", () => buildBridge());
  ipcMain.handle("sendMessage", (_e, id: string, text: string, attachments?: Attachment[]) => { accounts.requireWorkspace(); checkInstalling(); return runs.send(id, text, attachments); });
  ipcMain.handle("steerRun", (_e, id: string, text: string, attachments: Attachment[] | undefined, mode: string) => {
    accounts.requireWorkspace();
    checkInstalling();
    return runs.steer(id, String(text ?? ""), attachments, mode === "redirect" ? "redirect" : mode === "queue" ? "queue" : "steer");
  });
  ipcMain.handle("cancelTask", (_e, id: string, task: string) => runs.cancelTask(id, task));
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

/** Store only overrides. Resolve empty fields against the latest settings at the start of each turn. */
function cleanOptions(options?: Partial<RunOptions>): RunOptions {
  const opts: RunOptions = {
    codexModel: String(options?.codexModel ?? ""),
    codexEffort: String(options?.codexEffort ?? ""),
    claudeModel: String(options?.claudeModel ?? "").trim(),
    claudeEffort: String(options?.claudeEffort ?? ""),
    paths: cleanGrants(options?.paths),
    permission: PERMISSIONS.includes(options?.permission as Permission) ? (options!.permission as Permission) : "whitelist",
    allowOnce: cleanRules(options?.allowOnce),
    groupId: /^[\w-]{1,41}$/.test(String(options?.groupId ?? "")) ? String(options!.groupId) : undefined,
  };
  // per-conversation model / reasoning level of other members (Gemini, DeepSeek, API agents), keyed by agent id
  const am: NonNullable<RunOptions["agentModels"]> = {};
  for (const [id, v] of Object.entries(options?.agentModels ?? {})) {
    if (!/^[\w-]{1,40}$/.test(id) || !v || typeof v !== "object") continue;
    const model = String(v.model ?? "").trim();
    const effort = String(v.effort ?? "").trim();
    if (model && !/^[\w.:\/@-]{1,120}$/.test(model)) throw new Error(`${id} 模型名称无效：${model}`);
    if (effort && !/^[a-z]{1,10}$/.test(effort)) throw new Error(`${id} 思考等级无效：${effort}`);
    if (model || effort) am[id] = { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  }
  if (Object.keys(am).length) opts.agentModels = am;
  validateModelOptions(opts);
  return opts;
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

async function autorun() {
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
  const meta = await runs.start(task, workdir, project.id, {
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
    setTimeout(async () => {
      const m2 = await runs.start(task2, workdir, project.id, {
        codexModel: process.env.MAO_AUTORUN_CODEX_MODEL ?? "",
        codexEffort: process.env.MAO_AUTORUN_CODEX_EFFORT ?? "",
      });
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
  // A process exit is published before its final status, and can start a
  // queued turn or a different lead. Observe the settled conversation instead.
  const onSettled = async () => {
    if ((task2 && focus === meta.id) || [...waitFor].some((id) => runs.meta(id)?.status === "running")) return;
    runs.off("runs", onSettled);
    if (shot) {
      win?.webContents.send("selectRun", focus);
      await new Promise((r) => setTimeout(r, 1500));
      await capture(shot);
    }
    if (process.env.MAO_AUTOQUIT === "1") setImmediate(() => app.quit());
  };
  runs.on("runs", onSettled);
  void onSettled();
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
  // A board first created *after* startup may already contain decisions on
  // the very first poll. Skip only notes that predate this desktop session.
  const openedAt = Date.now();
  const seen = new Map<string, { mtime: number; ino: number; lastNoteAt: number }>();
  const tick = () => {
    for (const p of projects.list()) {
      const f = boardPath(p.id);
      let stat;
      try {
        stat = statSync(f, { throwIfNoEntry: false });
      } catch {
        continue;
      }
      const s = seen.get(p.id);
      if (!stat || (s && s.mtime === stat.mtimeMs && s.ino === stat.ino)) continue;
      const b = readBoard(f);
      const since = s?.lastNoteAt ?? importedNotes.get(p.id) ?? openedAt - 1;
      importedNotes.delete(p.id);
      const notes = b.notes.filter((n) => n.at > since);
      if (notes.length) {
        const conversations = runs.list().filter((r) => r.projectId === p.id && !r.coordinator && !r.isolatedModule);
        for (const n of notes) {
          const fromTitle = n.from === "app" ? "系统" : (b.conversations[n.from]?.title ?? n.from);
          for (const r of conversations) {
            const mine = r.id === n.from;
            const addressed = n.to === r.id || (n.to === "all" && r.status === "running");
            if (mine || addressed) runs.pushExternal(r.id, { k: "note", from: n.from, fromTitle, to: n.to, kind: n.kind, text: n.text, mine });
          }
        }
      }
      seen.set(p.id, { mtime: stat.mtimeMs, ino: stat.ino, lastNoteAt: notes.reduce((at, n) => Math.max(at, n.at), since) });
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
  takeOverOldKeys();
  accounts = new Accounts();
  applyLoginHomes(loadSettings()); // 「独立登录」, before anything asks a CLI who is signed in
  applyAgentPaths(loadSettings()); // 「程序路径」 overrides, before anything looks for the CLIs
  useManagedPath(); // app-installed Node.js / CLIs (userData/tools) first on PATH for everything we start
  quietAgyUpdater(); // Windows: agy's detached updater would flash a terminal window
  applyKeys(); // DEEPSEEK_API_KEY / GEMINI_API_KEY saved in Settings
  installer = new ToolInstaller();
  installer.on("changed", () => pushSetup());
  void cleanStaging();
  // Lightbox only. Keep original images out of renderer IPC and JS strings.
  protocol.handle("studio-attachment", async (req) => {
    const url = new URL(req.url);
    const file = req.method === "GET" && url.hostname === "image" && await imagePath(url.searchParams.get("path") ?? "");
    if (!file) return new Response(null, { status: 404 });
    return net.fetch(pathToFileURL(file).href);
  });
  agents = new AgentStore();
  async function confirmAction(runId: string | undefined, title: string, show: () => Promise<Electron.MessageBoxReturnValue>) {
    const id = randomUUID();
    if (runId) runs.pushExternal(runId, { k: "attention", id, open: true, title });
    try {
      return (await show()).response === 1;
    } finally {
      if (runId) runs.pushExternal(runId, { k: "attention", id, open: false });
    }
  }
  const computer = new ComputerController(createDesktopDriver(macPermissions), caller => runs?.computerScope(caller) ?? null, async scope => {
    if (scope.permission === "full") return true;
    const options = {
      type: "question" as const, title: "Computer Use", message: `${scope.name} 请求本轮桌面访问权限`,
      detail: `对话「${scope.conversation}」的智能体${scope.turnReadOnly ? "可以观察桌面" : "可以观察和操作桌面"}。相关画面和文本可能会传给你为智能体配置的模型。本轮权限一次确认，结束后自动失效。`,
      buttons: ["拒绝", "允许本轮"], defaultId: 1, cancelId: 0, noLink: true,
    };
    return confirmAction(scope.runId, options.message, () => win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options));
  });
  const appSrv = await startAppServer(agents, macPermissions, async ({ name, project, detail, runId, turnId }) => {
    const message = name + " 请求将隔离副本中的改动写入项目";
    const source = runId && runs?.isCurrentTurn(runId, turnId) && runs.meta(runId)?.workdir === project ? runId : undefined;
    return confirmAction(source, message, () => dialog.showMessageBox({
      type: "question", title: "审查组长的改动", message,
      detail: project + "\n\n" + detail, buttons: ["拒绝", "批准写入"], defaultId: 0, cancelId: 0, noLink: true,
    }));
  }, (caller, action) => computer.run(caller, action), {
    read: (id) => quota.q.apiBalances?.[id],
    refused: (id, model) => quota.packRefused(id, model),
  }, (request, signal) => runs.projectConversations(request, signal));
  agents.on("changed", (list) => win?.webContents.send("agentsChanged", list));
  // live member availability (login / key / quota / usage limits reported by delegations), for the lead and the bridge
  // Focus and dispatch can arrive in the same event loop. Avoid re-running
  // discovery for every member and applying old cold-start data for ten minutes.
  let checkedAt = 0;
  const refreshStale = () => {
    const now = Date.now();
    if (now - checkedAt < 10_000 || profileIsGuest()) return;
    checkedAt = now;
    quota.refreshIfStale("claude", 2 * 60_000);
    quota.refreshCodexIfStale(2 * 60_000);
    if (geminiBackground()) quota.refreshIfStale("gemini", process.platform === "win32" ? 10 * 60_000 : 2 * 60_000);
    if (now - (quota.q.deepseek?.at ?? 0) >= 60_000) void quota.refreshDeepseek();
    void quota.refreshApiBalances("stale");
  };
  const seen = () => !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
  // Numbers that are only on screen may be a few minutes old. One that is missing since its limit was reset is read
  // again sooner, though not over and over. Choosing a member (statusSrc) still reads fresh ones.
  let shownAt = 0;
  let sooner = 0;
  const refreshShown = () => {
    const expired = quota.expired;
    if (!expired) sooner = 0;
    const wait = shownRefreshMinutes(win, expired, sooner);
    if (Date.now() - shownAt < wait * 60_000) return;
    if (expired) sooner++;
    shownAt = Date.now();
    refreshStale();
  };
  const effectiveModel = (id: string, pinned?: string) => {
    if (pinned) return pinned;
    const api = agents.get(id)?.openai;
    return glmPackModel(api, quota.q.apiBalances?.[id]) ?? api?.model;
  };
  const statusSrc: StatusSources = {
    auth: () => auth.info,
    quota: () => {
      refreshStale();
      return quota.q;
    },
    installed: (id) => {
      const a = agents.get(id);
      if (id === "claude") return !!locateClaude();
      if (id === "codex") return !!safe(locateCodex);
      if (id === "deepseek") return !ownHarness() || !!safe(locateDsh);
      if (a && isAntigravity(a)) return !!locateAgy();
      return true;
    },
    hasKey: (id) => {
      if (id !== "deepseek") return true;
      const k = keyInfo("deepseek");
      return k.stored || k.env || !!safe(deepseekKey);
    },
    agyLogin: () => {
      // Let this member-state read start any due quota refresh before the login-only probe.
      if (geminiBackground()) queueMicrotask(() => agyStatus().catch(() => {}));
      return agyCachedLogin();
    },
    model: id => effectiveModel(id),
    isAgy: (id) => {
      const a = agents.get(id);
      return !!a && isAntigravity(a);
    },
  };
  setStatusProvider(async (pins, efforts, prepare) => {
    refreshStale();
    await Promise.all(prepare.filter(id => !pins[id]).map(id => quota.prepareApi(id)));
    const roster = agents.all();
    const enabled = roster.filter(a => a.enabled);
    const routes = glmRoutes(enabled, quota.q, pins, efforts);
    const status = delegationStatus(["claude", ...enabled.map(a => a.id)], {
      ...statusSrc,
      model: id => pins[id] || routes[id]?.model || agents.get(id)?.openai?.model,
    });
    for (const a of roster) if (needsApiKey(a)) status.unavailable[a.id] = "缺少 API Key";
    return { ...status, routes };
  });
  runs = new RunManager({
    agents: () => agents.all().map(running),
    settings: loadSettings,
    beforeTurn: () => { checkInstalling(); applyLoginHomes(loadSettings()); }, // settings changed in the usual folder since the last turn
    modelEfforts: (id, model) => {
      const agent = agents.get(id);
      const source = agent?.openai ?? agent?.cli;
      return catalogEfforts(id, model, modelsCache, source && memberCatalogs.get(source)) ?? glmEfforts(agent?.openai?.baseUrl, model);
    },
    get agentsFile() {
      return agents.file;
    },
    get dispatchDirectory() {
      return accounts.dispatchDirectory;
    },
    appUrl: appSrv.url,
    appToken: appSrv.token,
    requireProject: (pid) => {
      accounts.requireWorkspace();
      const project = projects.get(pid);
      if (!project || project.removed) throw new Error("项目已不可用。");
    },
    projectRules: (pid) => projects.get(pid)?.allowRules ?? [],
    group: m => m.managedLead
      ? managedGroup(getPresets(), agents.all(), m.managedLead, m.options?.groupId, m.coordinator)
      : process.env.MAO_AUTORUN_TASK && m.options?.groupId === undefined
        ? resolveGroup(getPresets(), undefined, agents.all())
        : savedGroup(getPresets(), m.options?.groupId, agents.all()),
    memberState: (id, model) => memberState(id, { ...statusSrc, model: () => effectiveModel(id, model) }),
    memberQuota: (id, model) => quotaLeft(id, statusSrc, effectiveModel(id, model)),
    onDelegateResult: (who, ok, text) => (ok ? noteDelegationOk(who) : noteDelegationError(who, text)),
    groups: () => allGroups(getPresets(), agents.all()),
    earliestBack: (ids) => earliestBack(ids, quota.q),
    canResume: m => {
      checkInstalling();
      accounts.requireWorkspace();
      return !!m.projectId && accounts.status().sync !== "expired" &&
        (m.managedLead || m.coordinator ? coordination?.resumeEpoch(m) !== undefined :
          projects.list().some(p => p.id === m.projectId && path.resolve(p.folder) === path.resolve(m.workdir)));
    },
    browserMode: () => browserMode(),
  });
  projects = new ProjectStore(() => path.join(app.getPath("documents"), "Starweave"));
  try {
    if (accounts.status().mode === "legacy") migrateProjectGroups(projects);
    if (accounts.status().mode !== "guest") migrateCustomGroup(agents.all());
  } catch (e) {
    console.error("[groups] migration failed", e);
  }
  presetEvents.on("changed", (ps) => win?.webContents.send("groupPresets", ps));
  migrateLegacyRuns();
  runs.on("event", (id, ev) => win?.webContents.send("runEvent", id, ev));
  runs.on("actions", () => win?.webContents.send("actionsChanged"));
  const recoveryPoll = setInterval(() => {
    try { runs.pollDispatch(); } catch (error) { console.warn("[dispatch] 无法检查调度记录", error); }
  }, 2000);
  recoveryPoll.unref();
  app.once("will-quit", () => clearInterval(recoveryPoll));
  runs.on("runs", (list) => win?.webContents.send("runsChanged", list));
  runs.on("activity", (a: Record<string, number>) => {
    win?.webContents.send("activity", a);
    keepAwake(Object.values(a).some((count) => count > 0));
  });
  auth = new AuthManager(() => accounts.status().mode !== "guest", () => runs.list().some(r => r.status === "running"));
  auth.findAgent = (id) => agents.get(id);
  auth.on("changed", (a) => {
    win?.webContents.send("auth", a);
    pushSetup();
  });
  runs.on("claudeAuthSuspect", () => auth.claudeMaybeLoggedOut());
  if (accounts.status().mode !== "guest") {
    auth.checkAll(accounts.status().mode === "legacy");
    chromeInfo(loadSettings().browserMode).catch(() => {});
  }
  try {
    installGitHooks(); // 铁律「不擅自署名」 for the agents' git commits
  } catch {
    /* the prompt rule still applies */
  }
  quota = new QuotaTracker(agents);
  accounts.on("changed", status => win?.webContents.send("accountChanged", status));
  let quotaOwner = accounts.status().user?.id ?? accounts.status().mode;
  accounts.attach(
    () => !transfer?.busy && !handoffs?.busy && !coordination?.busy() && !idleUpdate?.installing && !runs.list().some(r => r.status === "running"),
    () => {
      const owner = accounts.status().user?.id ?? accounts.status().mode;
      const ownerChanged = owner !== quotaOwner;
      if (ownerChanged) {
        checks = undefined;
        clearAccountLimits();
        forgetAgyStatus();
        checkedAt = 0;
        quota.resetForProfile();
        quotaOwner = owner;
      }
      applyKeys();
      applyLoginHomes(loadSettings());
      applyAgentPaths(loadSettings());
      quota.forgetDeepseek();
      agents.loadProfile();
      if (accounts.status().mode !== "guest") migrateCustomGroup(agents.all());
      resetModelCaches();
      if (accounts.status().mode === "guest") auth.suspend();
      else if (ownerChanged) void auth.checkAll(false);
      else auth.recheckInstalled();
      win?.webContents.send("groupPresets", getPresets());
      win?.webContents.send("envChanged");
      pushSetup();
      if (accounts.status().mode !== "guest") {
        void chooseEngine().catch(() => {});
        if (ownerChanged) void quota.refreshCodex();
        void quota.refreshDeepseek();
        quota.refreshIfStale("claude", 10 * 60_000);
        if (geminiBackground()) quota.refreshIfStale("gemini", 10 * 60_000);
      }
    },
  );
  agents.on("changed", () => accounts.changedSoon());
  settingsEvents.on("changed", () => accounts.changedSoon());
  keyEvents.on("changed", () => accounts.changedSoon());
  agents.on("changed", () => void quota.refreshApiBalances("changed"));
  let pendingQuotaNotice = false;
  quota.on("changed", (q, source, id) => {
    // Coalesce simultaneous starts/finishes, never wait for slower providers.
    if (!pendingQuotaNotice) {
      pendingQuotaNotice = true;
      setImmediate(() => {
        pendingQuotaNotice = false;
        if (win && !win.isDestroyed()) win.webContents.send("quota", quota.q);
      });
    }
    // a fresh reading with room left ends a usage limit noted from a failed delegation
    if (source === "apiBalances" && id) clearRecoveredBalance(id, { ...statusSrc, quota: () => q });
    const c = q.codex;
    if (source === "codex" && c && Date.now() - c.at < 60_000 && [c.short, c.weekly].every((w) => !w || w.usedPercent < 100 || w.resetsAt <= Date.now()))
      clearLimit("codex", true);
    if (source === "deepseek" && q.deepseek?.available && !q.deepseek.error) clearLimit("deepseek", true);
    const g = q.gemini;
    if (source === "gemini" && g && !g.failed && Date.now() - g.at < 60_000 && [g.short, g.weekly].every((w) => !w || w.usedPercent < 100 || w.resetsAt <= Date.now()))
      for (const a of agents.all()) if (isAntigravity(a)) clearLimit(a.id, true);
  });
  quota.watchCodexAccount(() => clearLimit("codex"));
  let claudeIn = auth.info.claude?.state === "ok";
  auth.on("changed", (a) => {
    const was = claudeIn;
    claudeIn = a.claude?.state === "ok";
    if (was || !claudeIn) return;
    // Signed in again, maybe with another account
    clearLimit("claude");
    void quota.refreshClaude();
  });
  runs.on("claudeQuota", (info, at) => quota.fromClaudeEvent(info, at));
  runs.on("workerDone", (who: string) => {
    const a = agents.get(who);
    if (who === "codex") quota.refreshCodex();
    else if (who === "deepseek") quota.refreshDeepseek();
    else if (a?.type === "openai") void quota.afterApiUse(who);
    else if (a && isAntigravity(a) && geminiBackground()) quota.refreshGemini();
  });
  void quota
    .seedClaudeFromLogs(
      runs
        .list()
        .slice(0, 10)
        .map((r) => path.join(runs.runDir(r.id), "claude.jsonl")),
    )
    .catch(() => {});
  void quota.refreshClaude();
  quota.refreshCodex();
  quota.refreshDeepseek();
  void quota.refreshApiBalances();
  if (geminiBackground()) quota.refreshGemini();
  setInterval(() => {
    quota.refreshCodex();
    // These start Claude Code and agy: not while nobody looks and nothing runs.
    if (seen() || !idle()) {
      quota.refreshIfStale("claude", 5 * 60_000);
      if (geminiBackground()) quota.refreshGemini();
    }
    quota.refreshDeepseek();
    void quota.refreshApiBalances();
  }, 10 * 60 * 1000);
  app.on("browser-window-focus", (_event, focused) => {
    if (focused === win) refreshShown();
  });
  const shownTimer = setInterval(refreshShown, 30_000).unref();
  app.once("will-quit", () => clearInterval(shownTimer));
  const idle = () => !runs.list().some((r) => r.status === "running");
  const idleUpdates = () => {
    if (accounts.status().mode === "guest" || !idle()) return;
    updateAgyIfDue(path.join(DATA, "agy-update.txt"));
    if (loadSettings().autoUpdateTools !== false) void updateOwnTools(idle);
  };
  if (!process.env.MAO_SMOKE) {
    setTimeout(idleUpdates, 3 * 60 * 1000);
    setInterval(idleUpdates, 30 * 60 * 1000);
  }
  projects.on("changed", (list) => win?.webContents.send("projectsChanged", list));
  watchBoards();
  updater = new Updater();
  const owner = () => accounts.status().user?.id ?? accounts.status().mode;
  let priorGuard = false;
  const changed = () => {
    win?.webContents.send("coordinationChanged");
    const state = updateView();
    if (priorGuard !== state.protected) {
      priorGuard = state.protected;
      win?.webContents.send("update", state);
    }
  };
  idleUpdate = new IdleUpdate({
    updater, file: path.join(DATA, "idle-update.json"),
    valid: grant => coordination.valid(grant),
    busy: () => transfer?.busy || handoffs?.transferring || hasPendingUploads() || coordination.busy() || runs.busyForUpdate(),
    inventory: () => [...projects.list().map(p => "p:" + p.id), ...runs.list().map(r => "r:" + r.id)],
    managed: (version, click) => coordination.managesUpdate(app.getVersion(), version, click),
    changed,
  });
  coordination = new CoordinationRuntime({
    owner, folder: DATA, projects: () => projects.list(), runs,
    leads: () => leadChoices(agents.all()).map(a => a.id),
    group: m => managedGroup(getPresets(), agents.all(), m.managedLead ?? "claude", m.options?.groupId, m.coordinator),
    git: coordinationGit, update: idleUpdate, changed: () => { changed(); idleUpdate.activity(); },
  });
  runs.coordination = coordination;
  const transferContext: TransferContext = {
    root: USER_DIR, version: app.getVersion(), projects, runs, boardPath,
    workdirs: id => coordination.transferWorkdirs(id),
    groups: () => {
      const available = new Set(leadChoices(agents.all()).map(a => a.id));
      return allGroups(getPresets(), agents.all()).filter(g => available.has(g.lead)).map(({ id, name }) => ({ id, name }));
    },
    progress: progress => win?.webContents.send("transferProgress", progress),
    importedBoard: (id, board) => importedNotes.set(id, board.notes.reduce((max, n) => Math.max(max, n.at), 0)),
  };
  transfer = new ProjectTransfer(transferContext);
  handoffs = new DeviceHandoffs({ ...transferContext, accounts, installing: () => idleUpdate.installing,
    changed: state => { if (win && !win.isDestroyed()) win.webContents.send("handoffsChanged", state); },
  });
  const observe = () => { coordination.observe(); idleUpdate.activity(); };
  runs.on("runs", observe);
  const checkStalls = setInterval(() => {
    try { coordination.stalls(); } catch (e) { console.warn("[coordination]", e); }
  }, 60_000).unref();
  app.once("will-quit", () => clearInterval(checkStalls));
  runs.on("event", (id, ev) => {
    if (ev.k === "note" && ev.from === "app" || ev.k === "tool" && ev.name.endsWith("wait_for_files")) {
      try { coordination.signal(id, "conflict"); } catch (e) { console.warn("[coordination]", e); }
    }
  });
  runs.on("activity", idleUpdate.activity);
  projects.on("changed", observe);
  agents.on("changed", observe);
  accounts.on("changed", observe);
  app.once("will-quit", () => { coordination.close(); idleUpdate.stop(); });
  idleUpdate.start();
  updater.on("changed", (s) => {
    priorGuard = idleUpdate.holds(s.version);
    win?.webContents.send("update", { ...s, protected: priorGuard });
    // Test hook: MAO_UPDATE_SHOT=<png> captures the window once an update is ready.
    if (s.state === "ready" && process.env.MAO_UPDATE_SHOT) setTimeout(() => capture(process.env.MAO_UPDATE_SHOT!), 1500);
  });
  registerIpc();
  createWindow();
  setupTray({ idleUpdate, win: () => win, runs: () => runs.list(), update: () => updater.status, installUpdate: () => updater.install() });
  // Let the transfer clean up its private staging directories before Electron exits.
  app.on("before-quit", event => {
    if (event.defaultPrevented) return;
    const wait = transfer.busy || handoffs.busy;
    const stopped = handoffs.close();
    if (wait) {
      event.preventDefault();
      void Promise.all([stopped, transfer.cancel()]).then(() => app.quit());
    }
  });
  watchForNotifications();
  updater.start();
  win!.webContents.once("did-finish-load", () => {
    idleUpdate.ready();
    observe();
  });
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
  const gate = new NoticeGate();
  // Allow the scheduler to publish the whole batch (including any automatic
  // repair) before notifying. Transient and already cleared blocks disappear.
  let touched = new NoticeBatch();
  let alerts: NodeJS.Timeout | undefined;
  runs.on("event", (id: string, e: RunEvent) => {
    if (!touched.add(id, e)) return;
    alerts ??= setTimeout(async () => {
      alerts = undefined;
      const batch = touched;
      touched = new NoticeBatch();
      if (accounts.status().mode === "guest") return;
      try {
        const items = await runs.listActions(new Set(projects.list().map(p => p.id)));
        for (const item of items) {
          if (!batch.has(item)) continue;
          const key = causeOf(item);
          if (!key || !gate.allow(item.projectId || item.runId, key)) continue;
          const title = item.kind === "stall" ? "成员疑似停滞" : item.kind === "conflict" ? "派工等待文件锁" : "交付需要验证";
          notifyAway(title, "「" + item.thread + "」" + (affectedTasks(item) ? " · " + affectedTasks(item) + " 项受阻" : "") + "，点这里查看。", item.runId);
        }
      } catch (error) { console.warn("[dispatch] 提醒读取失败", error); }
    }, 1200);
  });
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
  // An agent needs the user to log in.
  const authWas: Record<string, string> = {};
  auth.on("changed", (a: Record<string, { state: string }>) => {
    for (const [id, s] of Object.entries(a)) {
      if (s.state === "needed" && authWas[id] !== "needed" && gate.allow("login", id)) {
        const name = id === "claude" ? "Claude" : id === "codex" ? "Codex" : (agents.get(id)?.name ?? id);
        notifyAway(`${name} 需要登录`, "有任务在等它登录，点这里打开窗口完成登录。");
      }
      authWas[id] = s.state;
    }
  });
  updater.on("changed", updateTray);
}

// will-quit: after before-quit was not cancelled (the tray may ask first while tasks run).
app.on("will-quit", () => {
  runs?.stopAll();
  auth?.stopAll();
});
app.on("window-all-closed", () => app.quit());
