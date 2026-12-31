// Settings → 智能体 → 安装与登录: what each card shows (installed? logged in? key?), wired to the
// installer (tools.ts), the login manager (auth.ts) and the stored API keys (apikeys.ts).
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { managedAgy, managedBrowserMcp, deepseekKey, locateAgy, locateCodex, locateDsh, managedClaude, managedCodex, managedNode } from "../../../../packages/bridge/src/locate";
import type { AgentDef } from "../../../../packages/bridge/src/registry";
import type { SetupInfo, SetupTool } from "../shared/types";
import { agyCachedLogin, agyLoggingIn, agyStatus } from "./antigravity";
import { keyInfo } from "./apikeys";
import { chromeCached, chromeInfo, chromeReady } from "./chrome";
import { loadSettings } from "./settings";
import type { AuthManager } from "./auth";
import { runVersion } from "./agentpaths";
import { newerVersion } from "./npmPackage";
import { TOOLS, locateClaude } from "./paths";
import { NPM_PKG, type ToolInstaller } from "./tools";

const safe = <T>(f: () => T): T | null => {
  try {
    return f();
  } catch {
    return null;
  }
};

/** Version strings, per program path (a --version run can take seconds). */
const versions = new Map<string, string>();
async function versionOf(exe: string | null): Promise<string | undefined> {
  if (!exe) return undefined;
  if (versions.has(exe)) return versions.get(exe);
  const v = await runVersion(exe, 8000);
  const text = v.ok ? v.text.replace(/\s*\(.*\)\s*$/, "").slice(0, 60) : "";
  versions.set(exe, text);
  return text;
}
export const forgetVersions = () => versions.clear();

let nodeVersion: { exe: string; v: string } | null = null;
function managedNodeVersion(): Promise<string | null> {
  const exe = managedNode();
  if (!exe) return Promise.resolve(null);
  if (nodeVersion?.exe === exe && nodeVersion.v) return Promise.resolve(nodeVersion.v);
  return new Promise((resolve) =>
    execFile(exe, ["-v"], { windowsHide: true, timeout: 10000 }, (err, out) => {
      const v = err ? "" : String(out).trim();
      nodeVersion = { exe, v };
      resolve(v || null);
    }),
  );
}

export async function setupInfo(
  ctx: { auth: AuthManager; installer: ToolInstaller; agents: () => AgentDef[] },
  withVersions: boolean,
  /** may run agy (sign-in check, version); false = use what is already known */
  probeAgy = true,
): Promise<SetupInfo> {
  const claude = locateClaude();
  const codex = safe(locateCodex);
  const dsh = safe(locateDsh);
  const ds = keyInfo("deepseek");
  // Gemini (built in) = Antigravity CLI on the Google subscription: the app's own copy, else ~/.local/bin/agy
  const agy = safe(locateAgy) ?? null;
  const own = loadSettings().ownLogins;
  const tools: SetupTool[] = [
    { id: "claude", path: claude, managed: !!claude && claude === managedClaude(), auth: ctx.auth.info.claude, ownLogin: !!own?.claude },
    { id: "codex", path: codex, managed: !!codex && codex === managedCodex(), auth: ctx.auth.info.codex, ownLogin: !!own?.codex },
    // Windows: a DEEPSEEK_API_KEY set in the user environment after the app started is found too.
    { id: "dsh", path: dsh, managed: false, inUse: loadSettings().deepseekHarness === true, key: { stored: ds.stored, env: ds.env || (!ds.stored && !!safe(deepseekKey)) } },
    { id: "gemini", path: agy, managed: !!agy && agy === safe(managedAgy) },
  ];
  // Browser tools (Playwright MCP + its Chromium), installed by the app only.
  const bm = safe(managedBrowserMcp) ?? null;
  const ch = await chromeInfo(loadSettings().browserMode, withVersions);
  tools.push({
    id: "browser",
    path: bm?.script ?? null,
    managed: !!bm,
    version: bm ? safe(() => "v" + JSON.parse(readFileSync(path.join(path.dirname(bm.script), "package.json"), "utf8")).version) ?? undefined : undefined,
    chrome: { ...ch, mode: browserMode(ch) },
  });
  // `agy models` is a network call: run it on a full refresh, otherwise use the last answer
  // the quick pass (settings page opening) never waits for it: the full pass right after fills it in
  const loggedIn = agy ? (withVersions && probeAgy ? (await agyStatus(process.platform !== "win32"))?.ok : agyCachedLogin()) : undefined;
  const gem = tools.find((t) => t.id === "gemini")!;
  gem.agy = { loggedIn, loggingIn: agyLoggingIn() };
  if (withVersions)
    await Promise.all(
      tools.map(async (t) => {
        if (t.id === "browser" || (t.id === "dsh" && !t.inUse)) return;
        if (t.id === "gemini" && !probeAgy) return; // agy not run in the background: the version comes with 重新检测
        t.version = await versionOf(t.path);
        // Each Claude Code only offers the models it knows: Opus 5.6 needs 2.1.354.
        if (t.id === "claude") t.update = await newerVersion(NPM_PKG.claude, t.version);
      }),
    );
  return { tools, jobs: ctx.installer.jobs, toolsDir: TOOLS, node: existsSync(TOOLS) ? await managedNodeVersion() : null };
}

/** Honor the user's choice or use a detected Claude in Chrome integration. */
export function browserMode(ch = chromeCached()): "own" | "isolated" {
  const m = loadSettings().browserMode;
  return m ?? (chromeReady(ch) ? "own" : "isolated");
}
