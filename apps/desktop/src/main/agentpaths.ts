// 「程序路径」: per-agent executable overrides (Settings → 智能体), auto-detection, a --version test,
// and the 「复制诊断信息」 report. The override is applied as CLAUDE_PATH / CODEX_PATH / DSH_PATH in this
// process (the bridge inherits it), so every lookup in the app and the bridge honours it.
// The diagnostics only contain paths, PATH, SHELL and yes/no facts: never another variable's value.
import { locateAgy } from "../../../../packages/bridge/src/locate";
import { app } from "electron";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { APP_NAME } from "../shared/brand";
import {
  CODEX_APP_PATHS,
  DSH_APP_PATHS,
  deepseekKey,
  managedBinDirs,
  managedClaude,
  managedCodex,
  managedNode,
  toolsDir,
  locateCodex,
  locateDsh,
  resetLocateCache,
  shellEnvInfo,
  shellWhich,
  unixCandidates,
  which,
} from "../../../../packages/bridge/src/locate";
import type { AgentPathId, AgentPathTest, Settings } from "../shared/types";
import { BRIDGE, PACKAGED, claudeExtraPaths, locateClaude, resetClaudeCache } from "./paths";

const WIN = process.platform === "win32";
export const AGENT_PATH_IDS: AgentPathId[] = ["claude", "codex", "dsh"];
const ENV: Record<AgentPathId, string> = { claude: "CLAUDE_PATH", codex: "CODEX_PATH", dsh: "DSH_PATH" };
const LABEL: Record<AgentPathId, string> = { claude: "Claude Code", codex: "Codex", dsh: "DeepSeek Harness (dsh)" };

/** The environment's own CLAUDE_PATH etc. (from the system or ~/.zshrc), taken before the first override. */
let original: Record<string, string | undefined> | null = null;

function locate(id: AgentPathId): string | null {
  try {
    return id === "claude" ? locateClaude() : id === "codex" ? locateCodex() : locateDsh();
  } catch {
    return null;
  }
}
const resetAll = () => {
  resetLocateCache();
  resetClaudeCache();
};

/** Set CLAUDE_PATH / CODEX_PATH / DSH_PATH from the settings (empty = the environment's own value, or discovery). */
export function applyAgentPaths(s: Pick<Settings, "agentPaths">): void {
  if (!original) original = Object.fromEntries(Object.values(ENV).map((k) => [k, process.env[k]]));
  for (const id of AGENT_PATH_IDS) {
    const k = ENV[id];
    const v = s.agentPaths?.[id]?.trim() || original[k];
    if (v) process.env[k] = v;
    else delete process.env[k];
  }
  resetAll();
}

/** 「重新检测」: forget what was found (or not found) before. */
export const refreshAgentPaths = () => resetAll();

/** 「自动检测」: what discovery finds with no override at all. */
export function detectAgentPath(id: AgentPathId): string | null {
  const k = ENV[id];
  const saved = process.env[k];
  delete process.env[k];
  resetAll();
  try {
    return locate(id);
  } finally {
    if (saved !== undefined) process.env[k] = saved;
    resetAll();
  }
}

/** Run `<exe> --version` (no shell unless it is a .cmd/.bat on Windows; nothing is logged). */
export function runVersion(exe: string, timeoutMs = 20000): Promise<AgentPathTest> {
  return new Promise((resolve) => {
    if (!exe || !existsSync(exe)) return resolve({ ok: false, text: "", error: "文件不存在" });
    const script = WIN && /\.(cmd|bat)$/i.test(exe);
    const started = Date.now();
    const done = (err: any, stdout: string, stderr: string) => {
      const line = (String(stdout || "").trim() || String(stderr || "").trim()).split(/\r?\n/)[0]?.slice(0, 160) ?? "";
      if (err && !line) {
        const why = err.code === "EACCES" ? "没有执行权限（chmod +x）" : err.killed ? "超时没有响应" : err.code === "ENOENT" ? "无法启动" : `退出码 ${err.code ?? "?"}`;
        return resolve({ ok: false, text: "", error: why });
      }
      resolve({ ok: !err, text: line || "(没有输出)", error: err ? `退出码 ${err.code ?? "?"}` : undefined, durationSec: Math.round((Date.now() - started) / 100) / 10 });
    };
    try {
      if (script) execFile(`"${exe}"`, ["--version"], { shell: true, windowsHide: true, timeout: timeoutMs }, done);
      else execFile(exe, ["--version"], { windowsHide: true, timeout: timeoutMs }, done);
    } catch (e: any) {
      resolve({ ok: false, text: "", error: e?.message ?? String(e) });
    }
  });
}

/** 「测试」 in Settings: the typed path, or (empty) whatever the app uses now. */
export async function testAgentPath(id: AgentPathId, p: string): Promise<AgentPathTest> {
  const exe = p.trim() || locate(id);
  if (!exe) return { ok: false, text: "", error: "找不到程序" };
  return { ...(await runVersion(exe)), path: exe };
}

/** Places we look on this computer, for the diagnostics (static list; Windows discovery also asks the system). */
function candidates(id: AgentPathId): string[] {
  if (WIN) {
    const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    if (id === "dsh") return [path.join(local, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd")];
    if (id === "claude")
      return [process.env.NVM_SYMLINK, "C:\\nvm4w\\nodejs", path.join(process.env.APPDATA ?? "", "npm")].filter(Boolean).map((d) => path.join(d!, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"));
    return ["(Codex 桌面版：通过 Get-AppxPackage OpenAI.Codex 查找)"];
  }
  if (id === "claude") return unixCandidates("claude", claudeExtraPaths());
  if (id === "codex") return [...unixCandidates("codex"), ...CODEX_APP_PATHS()];
  return unixCandidates("dsh", DSH_APP_PATHS());
}

/** 「复制诊断信息」: plain text, no secrets (only PATH, SHELL, paths and yes/no). */
export async function diagnostics(settings: Settings): Promise<string> {
  const home = os.homedir();
  const short = (p: string) => (p.startsWith(home) ? "~" + p.slice(home.length) : p);
  const yes = (b: boolean) => (b ? "✓" : "✗");
  const L: string[] = [];
  L.push(`${APP_NAME} ${app.getVersion()} 诊断信息（${new Date().toISOString()}）`);
  L.push(`系统：${process.platform} ${process.arch} ${os.release()} · Electron ${process.versions.electron} · ${PACKAGED ? "安装版" : "开发版"}`);
  if (!WIN) {
    L.push(`SHELL：${process.env.SHELL ?? "(未设置)"}`);
    L.push(`登录 shell 环境：${!shellEnvInfo.tried ? "未读取" : shellEnvInfo.ok ? "已读取" : "失败：" + (shellEnvInfo.error ?? "未知")}`);
  }
  const sep = WIN ? ";" : ":";
  L.push("PATH：");
  for (const d of (process.env.PATH ?? "").split(sep).filter(Boolean)) L.push(`  ${yes(existsSync(d))} ${short(d)}`);
  for (const id of AGENT_PATH_IDS) {
    L.push("");
    L.push(`[${LABEL[id]}]`);
    const set = settings.agentPaths?.[id]?.trim();
    L.push(`  设置里的程序路径：${set ? short(set) + (existsSync(set) ? "" : "（文件不存在）") : "(未设置)"}`);
    const envOwn = original ? original[ENV[id]] : process.env[ENV[id]];
    L.push(`  环境变量 ${ENV[id]}：${envOwn ? short(envOwn) + (existsSync(envOwn) ? "" : "（文件不存在）") : "(未设置)"}`);
    const found = locate(id);
    L.push(`  正在使用：${found ? short(found) : "未找到"}`);
    const cmd = WIN ? (id === "claude" ? "claude.exe" : id) : id;
    const w = which(cmd);
    L.push(`  PATH 里的 ${cmd}：${w.length ? w.map(short).join("，") : "没有"}`);
    if (!WIN) L.push(`  登录 shell（command -v ${id}）：${short(shellWhich(id) ?? "没有")}`);
    L.push("  查找过的位置：");
    for (const c of candidates(id)) L.push(`    ${c.startsWith("(") ? "·" : yes(existsSync(c))} ${short(c)}`);
    if (found) {
      const v = await runVersion(found, 10000);
      L.push(`  --version：${v.ok ? v.text : "失败：" + (v.error ?? "") + (v.text ? " " + v.text : "")}`);
    }
  }
  L.push("");
  L.push(`DeepSeek 执行方式：${settings.deepseekHarness ? "本机的 DeepSeek Harness" : "内置接口（不使用 dsh）"}`);
  L.push(`DEEPSEEK_API_KEY：${deepseekKey() ? "已设置" : "未设置"}（只显示是否设置） · Antigravity CLI：${short(locateAgy() ?? "没有")}`);
  L.push(`应用安装的工具：${short(toolsDir() || "(无)")} · Node.js ${managedNode() ? "✓" : "✗"} · Claude Code ${managedClaude() ? "✓" : "✗"} · Codex ${managedCodex() ? "✓" : "✗"}`);
  L.push(`  PATH 前面加上：${managedBinDirs().map(short).join("，") || "(无)"}`);
  L.push(`Bridge：${existsSync(BRIDGE) ? "已就绪" : "未编译"}`);
  return L.join("\n");
}
