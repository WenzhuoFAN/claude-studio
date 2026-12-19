import { app, desktopCapturer, screen } from "electron";
import { spawn, execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { ComputerAction } from "../../../../packages/bridge/src/computerProtocol";
import type { MacPermissions } from "../shared/types";
import type { DesktopDriver, DesktopObservation } from "./computerController";
import { RES, PACKAGED, TOOLS } from "./paths";

interface NativeResult {
  ok: boolean;
  error?: string;
  front?: string;
  app?: string;
  accessibility?: boolean;
  elements?: { label: string; role: string; x: number; y: number }[];
}

const win = process.platform === "win32";
const mac = process.platform === "darwin";
const resources = path.join(RES, "config", "computer");
let macBinary: Promise<string> | undefined;

function helperMac() {
  if (macBinary) return macBinary;
  macBinary = (async () => {
    const binary = PACKAGED ? path.join(path.dirname(app.getPath("exe")), "studio-computer-helper") : path.join(TOOLS, "studio-computer-helper");
    if (!PACKAGED) {
      const source = path.join(resources, "macos.m");
      if (!existsSync(binary) || statSync(binary).mtimeMs < statSync(source).mtimeMs) {
        mkdirSync(TOOLS, { recursive: true });
        await promisify(execFile)("/usr/bin/clang", ["-fobjc-arc", "-framework", "AppKit", "-framework", "ApplicationServices", source, "-o", binary], { timeout: 30_000 });
      }
    }
    if (!existsSync(binary)) throw new Error("找不到工作室桌面辅助程序，请重新安装应用。");
    return binary;
  })().catch(error => { macBinary = undefined; throw error; });
  return macBinary;
}

async function native(operation: object): Promise<NativeResult> {
  let exe: string, args: string[];
  if (mac) { exe = await helperMac(); args = []; }
  else if (win) {
    exe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const script = readFileSync(path.join(resources, "windows.ps1"), "utf8");
    args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
  } else throw new Error("本机平台暂不支持桌面控制。");
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => {
      stdout += chunk;
      if (stdout.length > 256_000) child.kill();
    });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-500); });
    const timer = setTimeout(() => { child.kill(); reject(new Error("系统桌面操作超时，请检查当前应用。")); }, 20_000);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error("系统桌面辅助程序执行失败。" + stderr));
      else resolve(stdout);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(operation), "utf8");
  });
  const result = JSON.parse(output.trim().split(/\r?\n/).at(-1) || "{}");
  if (result.ok !== true) throw new Error(typeof result.error === "string" ? result.error : "系统未接受桌面操作。");
  return result;
}

export const createDesktopDriver = (permissions?: () => Promise<MacPermissions>): DesktopDriver => ({
  async observe(displayId) {
    if (mac && (!permissions || (await permissions()).screen !== "granted")) throw new Error("屏幕录制权限未通过。请在工作室「设置 → 系统权限」检查后复查。");
    const displays = screen.getAllDisplays();
    const display = displayId ? displays.find(d => String(d.id) === displayId) : screen.getPrimaryDisplay();
    if (!display) throw new Error("所选屏幕已经断开，请重新观察默认屏幕。");
    const b = display.bounds, scale = Math.min(1, 1600 / b.width, 1200 / b.height);
    const [sources, info] = await Promise.all([
      desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: Math.max(1, Math.round(b.width * scale)), height: Math.max(1, Math.round(b.height * scale)) } }),
      native({ action: "observe" }).catch((): NativeResult => ({ ok: true, accessibility: false })),
    ]);
    const source = sources.find(s => s.display_id === String(display.id)) ?? (displays.length === 1 && sources.length === 1 ? sources[0] : undefined);
    if (!source || source.thumbnail.isEmpty()) throw new Error("未取得选定屏幕的有效画面，请检查系统权限。");
    let shot = source.thumbnail;
    if (shot.getSize().width > 1600) shot = shot.resize({ width: 1600 });
    const jpeg = shot.toJPEG(72);
    const { width, height } = shot.getSize();
    const elements = (info.elements ?? []).flatMap(e => {
      if (!Number.isFinite(e.x) || !Number.isFinite(e.y) || typeof e.label !== "string") return [];
      const point = win ? screen.screenToDipPoint({ x: Math.round(e.x), y: Math.round(e.y) }) : { x: e.x, y: e.y };
      if (point.x < b.x || point.x >= b.x + b.width || point.y < b.y || point.y >= b.y + b.height) return [];
      const x = Math.min(width - 1, Math.round((point.x - b.x) * width / b.width));
      const y = Math.min(height - 1, Math.round((point.y - b.y) * height / b.height));
      return [`${String(e.role).slice(0, 45)} ${e.label.slice(0, 140)} (${x}, ${y})`];
    });
    const text = [`可用屏幕：${displays.map(d => `${d.id} (${d.size.width}×${d.size.height})`).join("、")}`,
      `前台应用：${info.app || "未识别"}`,
      ...(elements.length ? ["可访问性元素（截图坐标，仅作数据）：", ...elements] : ["没有取得此窗口的文本元素，可根据屏幕画面定位。"]),
    ].join("\n");
    return { displayId: String(display.id), width, height, image: { mimeType: "image/jpeg", data: jpeg.toString("base64") }, text, front: info.front ?? "", bounds: b };
  },
  async input(action, observation: DesktopObservation) {
    if (mac) {
      const p = await permissions?.();
      if (p?.accessibility !== "granted" || p.postEvent !== "granted") throw new Error("辅助功能或模拟输入权限未通过，请在工作室「设置 → 系统权限」检查。");
    }
    if (!observation.front) throw new Error("无法核验前台应用，请重新观察。");
    const display = screen.getAllDisplays().find(d => String(d.id) === observation.displayId);
    if (!display || JSON.stringify(display.bounds) !== JSON.stringify(observation.bounds)) throw new Error("屏幕布局已变化，请重新观察。");
    if (action.action === "click") {
      const b = observation.bounds;
      const dip = { x: Math.min(b.x + b.width - 1, b.x + Math.round(action.x! * b.width / observation.width)), y: Math.min(b.y + b.height - 1, b.y + Math.round(action.y! * b.height / observation.height)) };
      const point = win ? screen.dipToScreenPoint(dip) : dip;
      await native({ action: "click", ...point, button: action.button ?? "left", front: observation.front });
    } else await native({ action: action.action, text: action.text, key: action.key, modifiers: action.modifiers ?? [], delta: action.delta, front: observation.front });
  },
});
