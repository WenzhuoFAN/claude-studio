// System tray: closing the window hides it to the notification area (设置 → 关闭窗口时最小化到托盘),
// running tasks keep going, and Windows notifications report when a task ends or needs the user.
import { app, BrowserWindow, dialog, Menu, nativeImage, Notification, Tray, type NativeImage } from "electron";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { APP_NAME } from "./paths";
import { loadSettings, saveSettings } from "./settings";
import type { IdleUpdate } from "./idleUpdate";
import type { RunMeta, UpdateStatus } from "../shared/types";

export interface TrayCtx {
  win: () => BrowserWindow | null;
  runs: () => RunMeta[];
  update: () => UpdateStatus;
  installUpdate: () => void;
  idleUpdate?: Pick<IdleUpdate, "protects" | "holds" | "activity">;
}

let ctx: TrayCtx;
let tray: Tray | null = null;
let menu: Menu | null = null;
let tip = "";
let quitting = false;
let base: NativeImage;
let busy: NativeImage;
const iconFile = (ext: "ico" | "png") => path.join(app.getAppPath(), "build", `icon.${ext}`);
const running = () => ctx.runs().filter((r) => r.status === "running");
const MAC = process.platform === "darwin";
/** where the app goes when the window is closed */
const PLACE = MAC ? "菜单栏" : "托盘";

export const isQuitting = () => quitting;
/** Before a real quit (tray 退出, Ctrl+Q, installing an update, Windows shutting down). */
export function markQuitting() {
  quitting = true;
}
/** An installer failed to start, so normal window closing and task prompts apply again. */
export function resetQuitting() {
  quitting = false;
}

export function showWindow() {
  const w = ctx?.win();
  if (!w) return;
  if (w.isMinimized()) w.restore();
  w.show();
  w.focus();
}

/**
 * The app icon framed in neon green (tasks running): a rounded green border with a soft outer glow,
 * instead of a dot — readable at menu-bar / taskbar size on light and dark bars.
 */
function withDot(img: NativeImage, S = 32, scaleFactor = 1): NativeImage {
  const src = img.resize({ width: S, height: S, quality: "best" });
  const buf = Buffer.from(src.toBitmap()); // BGRA
  const k = S / 32;
  const R = 7 * k; // corner radius of the frame
  // distance from a pixel centre to the rounded-rect outline
  const edge = (x: number, y: number) => {
    const px = x + 0.5,
      py = y + 0.5;
    const cx = Math.min(Math.max(px, R), S - R),
      cy = Math.min(Math.max(py, R), S - R);
    const inCorner = (px < R || px > S - R) && (py < R || py > S - R);
    const d = inCorner ? R - Math.hypot(px - cx, py - cy) : Math.min(px, py, S - px, S - py);
    return d; // >0 inside, distance to the border
  };
  for (let y = 0; y < S; y++)
    for (let x = 0; x < S; x++) {
      const d = edge(x, y);
      const i = (y * S + x) * 4;
      if (d < 0) {
        buf[i + 3] = 0; // outside the rounded frame: transparent
        continue;
      }
      // 2.2 px neon line (#39ff88) with a dark inner hairline, then a 2 px soft glow inside
      let a = 0,
        g: [number, number, number] = [0x88, 0xff, 0x39]; // BGR
      if (d < 2.4 * k) a = 1;
      else if (d < 3.2 * k) (g = [0x10, 0x14, 0x12]), (a = 0.9);
      else if (d < 5.2 * k) a = 0.35 * (1 - (d - 3.2 * k) / (2 * k));
      if (!a) continue;
      for (let c = 0; c < 3; c++) buf[i + c] = Math.round(buf[i + c] * (1 - a) + g[c] * a);
      buf[i + 3] = Math.max(buf[i + 3], Math.round(255 * a));
    }
  return nativeImage.createFromBitmap(buf, { width: S, height: S, scaleFactor });
}

export function setupTray(c: TrayCtx) {
  ctx = c;
  const png = nativeImage.createFromPath(iconFile("png"));
  base = process.platform === "win32" ? nativeImage.createFromPath(iconFile("ico")) : png.resize({ width: MAC ? 18 : 32, height: MAC ? 18 : 32, quality: "best" });
  if (base.isEmpty()) base = png;
  // macOS menu bar: 18 pt drawn at 36 px (@2x), so the green frame stays crisp and clearly visible
  busy = MAC ? withDot(png, 36, 2) : withDot(png);
  tray = new Tray(base);
  tray.on("click", () => {
    const w = ctx.win();
    if (w?.isVisible() && w.isFocused()) w.hide();
    else showWindow();
  });
  refreshTray();
  // A quit from elsewhere (macOS: ⌘Q / Dock → 退出): ask first while tasks run, like the tray's 退出.
  app.on("before-quit", (e) => {
    if (!quitting && running().length) {
      e.preventDefault();
      requestQuit();
      return;
    }
    markQuitting();
  });
  // macOS: clicking the Dock icon brings the hidden window back.
  app.on("activate", showWindow);
}

export function refreshTray() {
  if (!tray) return;
  const n = running().length;
  tray.setImage(n ? busy : base);
  tip = APP_NAME + (n ? ` · ${n} 个任务进行中` : "");
  tray.setToolTip(tip);
  const up = ctx.update();
  tray.setContextMenu(
    (menu = Menu.buildFromTemplate([
      { label: "显示主窗口", click: showWindow },
      {
        label: "新对话",
        click: () => {
          showWindow();
          ctx.win()?.webContents.send("trayNew");
        },
      },
      ...(up.state === "ready" ? [{ type: "separator" as const }, { label: ctx.idleUpdate?.holds(up.version) ? `查看 v${up.version} 安装状态` : `重启并更新到 v${up.version}`, click: () => requestUpdate("ready", up.version) }] : []),
      ...(up.state === "available" ? [{ type: "separator" as const }, { label: `下载新版本 v${up.version}…`, click: () => requestUpdate("available", up.version) }] : []),
      { type: "separator" },
      { label: "退出", click: () => requestQuit() },
    ])),
  );
}

let menuUpdate = "";
let lastNotice = "";

/** Only terminal states have a tray action. Progress is for the window. */
export function updateTray(s: UpdateStatus) {
  const key = s.state === "ready" || s.state === "available" ? s.state + ":" + s.version : "";
  if (key !== menuUpdate) {
    menuUpdate = key;
    refreshTray();
  }
  if (!key || key === lastNotice) return;
  lastNotice = key;
  if (s.state === "available") {
    notifyAway("有新版本", `v${s.version} 已发布。点菜单栏图标，选择「下载新版本」。`);
  } else if (ctx.idleUpdate?.holds(s.version)) {
    notifyAway("新版本已下载", `请在控制中心查看 v${s.version} 的安装授权和空闲状态。`);
  } else if (ctx.idleUpdate?.protects(s.version)) {
    notifyAway("新版本已下载", `v${s.version} 已准备好。从${PLACE}选择「重启并更新」安装，退出时不会自动安装。`);
  } else {
    notifyAway("新版本已下载", `v${s.version} 已准备好。从${PLACE}选择「重启并更新」，或下次退出时自动安装。`);
  }
}

/** Ignore actions from an outdated window or a menu left open during a recheck. */
export function requestUpdate(state: UpdateStatus["state"], version?: string) {
  const current = ctx.update();
  if (!version || current.version !== version || current.state !== state) return;
  if (state === "available") return ctx.installUpdate();
  if (state === "ready") return requestQuit(version);
}

/** Quit for real; asks first while tasks are running (they would be stopped). */
export async function requestQuit(update?: string) {
  if (update && ctx.idleUpdate?.holds(update)) {
    ctx.idleUpdate.activity();
    showWindow();
    notify("本机更新受项目统筹管理", `请在控制中心查看 v${update} 的安装授权和空闲状态。更新不会停止运行中的任务。`);
    return;
  }
  const n = running().length;
  if (n) {
    const w = ctx.win();
    const opts = {
      type: "warning" as const,
      title: APP_NAME,
      message: `还有 ${n} 个任务正在运行，${update ? "重启更新" : "退出"}会停止它们。`,
      detail: "停止的对话之后可以继续（会接着原来的上下文）。",
      buttons: [update ? "停止并重启" : "停止并退出", "取消"],
      defaultId: 1,
      cancelId: 1,
    };
    const r = w && w.isVisible() ? await dialog.showMessageBox(w, opts) : await dialog.showMessageBox(opts);
    if (r.response !== 0) return;
  }
  if (update) {
    // A periodic refresh can finish while the native confirmation is open.
    const current = ctx.update();
    if (current.state !== "ready" || current.version !== update || ctx.idleUpdate?.holds(update)) return;
    ctx.installUpdate();
  } else {
    markQuitting();
    app.quit();
  }
}

/** The window's X: hide to the tray (unless turned off). Returns true when the close was turned into a hide. */
export function onWindowClose(e: Electron.Event): boolean {
  if (quitting || !tray || loadSettings().minimizeToTray === false) return false;
  e.preventDefault();
  ctx.win()?.hide();
  const s = loadSettings();
  if (!s.trayHintShown) {
    saveSettings({ trayHintShown: true });
    notify(
      `已最小化到${PLACE}`,
      MAC ? "任务会继续运行。点菜单栏图标或 Dock 图标打开窗口，按 ⌘Q 退出。" : "任务会继续运行。单击托盘图标打开窗口，右键托盘图标可以退出。",
    );
  }
  return true;
}

/** Windows notification; clicking it opens the window (and the conversation, if given). */
export function notify(title: string, body: string, runId?: string) {
  console.log("[notify]", title, "/", body);
  if (!Notification.isSupported()) return;
  const n =new Notification({ title, body, icon: iconFile("png"), silent: false });
  n.on("click", () => {
    showWindow();
    if (runId) ctx.win()?.webContents.send("selectRun", runId);
  });
  n.show();
}

/** Notify only when the user is not looking at the window. */
export function notifyAway(title: string, body: string, runId?: string) {
  const w = ctx?.win();
  if (w && w.isVisible() && w.isFocused() && !w.isMinimized()) return;
  notify(title, body, runId);
}

/** Development test hooks (MAO_UI_SCRIPT): the tray click, a tray menu item, the tray state. */
export function trayTest(cmd: string): string {
  if (cmd === "click") tray?.emit("click");
  else if (cmd.startsWith("icon:")) writeFileSync(cmd.slice(5), busy.resize({ width: 128, height: 128, quality: "good" }).toPNG());
  else if (cmd.startsWith("menu:")) {
    const it = menu?.items.find((i) => i.label.startsWith(cmd.slice(5)));
    if (!it) return "no item " + cmd.slice(5);
    it.click();
  }
  const w = ctx.win();
  return JSON.stringify({ tip, items: menu?.items.map((i) => i.label).filter(Boolean), visible: !!w?.isVisible(), running: running().length });
}
