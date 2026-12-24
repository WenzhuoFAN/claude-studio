import { app } from "electron";
import os from "node:os";
import { findUnix, managedClaude } from "../../../../packages/bridge/src/locate";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { APP_NAME } from "../shared/brand";

export { APP_NAME };
// Electron derives these paths from the product name. Keep the original data
// and Chromium session together, including when running an isolated copy.
const userData = process.env.MAO_USER_DATA || path.join(app.getPath("appData"), "Claude 的工作室");
app.setName(APP_NAME);
app.setPath("userData", userData);
app.setPath("sessionData", userData);

/** Running from the installer build? */
export const PACKAGED = app.isPackaged;
/** Repo root in development (apps/desktop -> ../..). Not meaningful when packaged. */
export const ROOT = path.resolve(app.getAppPath(), "..", "..");
/** Read-only resources: the repo in development, <install>/resources when packaged. */
export const RES = PACKAGED ? process.resourcesPath : ROOT;

/** All user data (projects, boards, quota, agents, settings) and run logs live under userData. */
export const USER_DIR = app.getPath("userData");
export const DATA = path.join(USER_DIR, "data");
export const RUNS = path.join(USER_DIR, "runs");
export const LOGS = RUNS;

export const BRIDGE = PACKAGED ? path.join(RES, "bridge", "dist", "index.js") : path.join(ROOT, "packages", "bridge", "dist", "index.js");
export const CLAUDE_MD = path.join(RES, "CLAUDE.md");
export const ALLOWED_TOOLS = path.join(RES, "config", "claude-allowed-tools.json");
export const DEFAULT_WORKDIR = path.join(USER_DIR, "workspace");
/** App-managed Node.js and CLIs (Settings → 智能体 → 安装); the bridge gets it as MAO_TOOLS_DIR. */
export const TOOLS = path.join(USER_DIR, "tools");
process.env.MAO_TOOLS_DIR = TOOLS;
/** Project boards live in the app's data dir, never inside the user's project folder. */
export const BOARDS = path.join(DATA, "boards");
export const boardPath = (projectId: string) => path.join(BOARDS, projectId, "board.json");

/**
 * One-time move of the development data (repo/data and repo/logs/runs) into userData,
 * so nothing is lost when switching to the installed app. Existing userData is never overwritten.
 */
export function migrateRepoData(): string[] {
  const done: string[] = [];
  mkdirSync(DATA, { recursive: true });
  mkdirSync(RUNS, { recursive: true });
  if (process.env.MAO_USER_DATA) return done; // separate demo data folder: start empty
  const repoData = path.join(ROOT, "data");
  if (!PACKAGED && existsSync(repoData) && !existsSync(path.join(DATA, "projects.json"))) {
    cpSync(repoData, DATA, { recursive: true, force: false, errorOnExist: false });
    done.push(`data → ${DATA}`);
  }
  const repoRuns = path.join(ROOT, "logs", "runs");
  if (!PACKAGED && existsSync(repoRuns)) {
    let n = 0;
    for (const id of readdirSync(repoRuns)) {
      const to = path.join(RUNS, id);
      if (!existsSync(to)) {
        cpSync(path.join(repoRuns, id), to, { recursive: true });
        n++;
      }
    }
    if (n) done.push(`${n} runs → ${RUNS}`);
  }
  return done;
}

let claudeCache: string | null | undefined;
/** Forget the found location (after the 「程序路径」 setting changed). */
export const resetClaudeCache = () => {
  claudeCache = undefined;
};
/** macOS / Linux: where the native installer puts claude besides the usual bin folders. */
export const claudeExtraPaths = () => [path.join(os.homedir(), ".claude", "local", "claude"), path.join(os.homedir(), ".local", "bin", "claude")];

/** Find the native claude.exe (the npm shim is claude.cmd / claude.ps1 next to node). */
export function locateClaude(): string | null {
  if (claudeCache === null || (claudeCache && existsSync(claudeCache))) return claudeCache;
  const override = process.env.CLAUDE_PATH;
  if (override && existsSync(override)) return (claudeCache = override);
  // Installed by the app (Settings → 智能体 → 安装): before anything else.
  const managed = managedClaude();
  if (managed) return (claudeCache = managed);
  if (process.platform !== "win32") {
    // macOS: the native installer puts claude in ~/.local/bin or ~/.claude/local; npm / Homebrew put it on PATH.
    return (claudeCache = findUnix("claude", claudeExtraPaths()) ?? null);
  }
  const where = (name: string): string[] => {
    try {
      return execFileSync("where.exe", [name], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  };
  for (const p of where("claude.exe")) if (existsSync(p)) return (claudeCache = p);
  for (const shim of [...where("claude.cmd"), ...where("claude")]) {
    const exe = path.join(path.dirname(shim), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    if (existsSync(exe)) return (claudeCache = exe);
  }
  // Installed apps started from the Start Menu may have a shorter PATH: try the usual npm locations.
  for (const dir of [process.env.NVM_SYMLINK, "C:\\nvm4w\\nodejs", path.join(process.env.APPDATA ?? "", "npm")]) {
    if (!dir) continue;
    const exe = path.join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    if (existsSync(exe)) return (claudeCache = exe);
  }
  return (claudeCache = null);
}
