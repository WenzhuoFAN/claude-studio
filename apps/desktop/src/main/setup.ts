// Settings → 智能体 → 安装与登录: what each card shows (installed? logged in? key?), wired to the
// installer (tools.ts), the login manager (auth.ts) and the stored API keys (apikeys.ts).
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { agyInstallPath, managedBrowserMcp, deepseekKey, freshUserEnv, locateAgy, locateCodex, locateDsh, managedClaude, managedCodex, managedModules, managedNode } from "../../../../packages/bridge/src/locate";
import type { AgentDef } from "../../../../packages/bridge/src/registry";
import type { GeminiBackend, SetupInfo, SetupTool } from "../shared/types";
import { agyCachedLogin, agyLoggingIn, agyStatus, isAntigravity } from "./antigravity";
import { keyInfo } from "./apikeys";
import { chromeCached, chromeInfo, chromeReady } from "./chrome";
import { loadSettings } from "./settings";
import type { AuthManager } from "./auth";
import { runVersion } from "./agentpaths";
import { TOOLS, locateClaude } from "./paths";
import type { ToolInstaller } from "./tools";

const safe = <T>(f: () => T): T | null => {
  try {
    return f();
  } catch {
    return null;
  }
};
const isGemini = (a: AgentDef) => a.type === "cli" && (isAntigravity(a) || /gemini/i.test(`${a.id} ${a.name} ${a.cli?.args ?? ""}`));

/** Version strings, per program path (a --version run can take seconds). */
const versions = new Map<string, string>();
async function versionOf(exe: string | null): Promise<string | undefined> {
  if (!exe) return undefined;
  if (versions.has(exe)) return versions.get(exe);
  const v = await runVersion(exe, 15000);
  const text = v.ok ? v.text.replace(/\s*\(.*\)\s*$/, "").slice(0, 60) : "";
  versions.set(exe, text);
  return text;
}
export const forgetVersions = () => versions.clear();

function pkgVersion(script: string): string | undefined {
  // …/@google/gemini-cli/bundle/gemini.js → …/@google/gemini-cli/package.json
  try {
    return "v" + JSON.parse(readFileSync(path.join(path.dirname(path.dirname(script)), "package.json"), "utf8")).version;
  } catch {
    return undefined;
  }
}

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
  ctx: { auth: AuthManager; installer: ToolInstaller; agents: () => AgentDef[]; gemini: () => { node: string; script: string } | null; backend: () => GeminiBackend },
  withVersions: boolean,
): Promise<SetupInfo> {
  const claude = locateClaude();
  const codex = safe(locateCodex);
  const dsh = safe(locateDsh);
  const g = ctx.gemini();
  const ds = keyInfo("deepseek");
  const gk = keyInfo("gemini");
  const tools: SetupTool[] = [
    { id: "claude", path: claude, managed: !!claude && claude === managedClaude(), auth: ctx.auth.info.claude },
    { id: "codex", path: codex, managed: !!codex && codex === managedCodex(), auth: ctx.auth.info.codex },
    // Windows: a DEEPSEEK_API_KEY set in the user environment after the app started is found too.
    { id: "dsh", path: dsh, managed: false, key: { stored: ds.stored, env: ds.env || (!ds.stored && !!safe(deepseekKey)) } },
    {
      id: "gemini",
      path: g?.script ?? null,
      managed: !!g && !!managedModules() && g.script.startsWith(managedModules()),
      key: { stored: gk.stored, env: gk.env || (!gk.stored && !!freshUserEnv().env.GEMINI_API_KEY) },
      inTeam: ctx.agents().some(isGemini),
    },
  ];
  // Browser tools (Playwright MCP + its Chromium), installed by the app only.
  const bm = safe(managedBrowserMcp) ?? null;
  const ch = await chromeInfo(withVersions);
  tools.push({
    id: "browser",
    path: bm?.script ?? null,
    managed: !!bm,
    version: bm ? safe(() => "v" + JSON.parse(readFileSync(path.join(path.dirname(bm.script), "package.json"), "utf8")).version) ?? undefined : undefined,
    chrome: { ...ch, mode: browserMode(ch) },
  });
  // Gemini's other 连接方式: Antigravity CLI on the Google subscription.
  const agy = safe(locateAgy) ?? null;
  // `agy models` is a network call: run it on a full refresh, otherwise use the last answer
  const loggedIn = agy ? (withVersions || agyCachedLogin() === undefined ? (await agyStatus(withVersions))?.ok : agyCachedLogin()) : undefined;
  const gem = tools.find((t) => t.id === "gemini")!;
  gem.backend = ctx.backend();
  gem.agy = { path: agy, managed: !!agy && agy === agyInstallPath(), loggedIn, loggingIn: agyLoggingIn(), version: withVersions && agy ? await versionOf(agy) : undefined };
  if (withVersions)
    await Promise.all(
      tools.map(async (t) => {
        if (t.id === "browser") return;
        t.version = t.id === "gemini" ? (t.path ? pkgVersion(t.path) : undefined) : await versionOf(t.path);
      }),
    );
  return { tools, jobs: ctx.installer.jobs, toolsDir: TOOLS, node: existsSync(TOOLS) ? await managedNodeVersion() : null };
}

/** 「我的 Chrome」 unless the user chose the app's own browser, or the Claude extension is not there. */
export function browserMode(ch = chromeCachedOrNull()): "own" | "isolated" {
  const m = loadSettings().browserMode;
  return m ?? (chromeReady(ch) ? "own" : "isolated");
}
function chromeCachedOrNull() {
  return chromeCached();
}
