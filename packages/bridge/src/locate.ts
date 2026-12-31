// Locate the Codex and dsh executables at runtime. Nothing here is a versioned path.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const WIN = process.platform === "win32";

/** All matches for a command on PATH (where.exe on Windows, which -a elsewhere). */
export function which(name: string): string[] {
  try {
    const out = WIN
      ? execFileSync("where.exe", [name], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"], timeout: 10000 })
      : execFileSync("/usr/bin/which", ["-a", name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 });
    return out
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter((x) => x && existsSync(x));
  } catch {
    return [];
  }
}

/** macOS / Linux: the usual places a CLI lands when PATH is short (an app started from Finder). */
export function unixBinDirs(): string[] {
  const h = os.homedir();
  return [path.join(h, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", path.join(h, ".npm-global", "bin"), path.join(h, ".local", "node", "bin"), path.join(h, ".volta", "bin"), path.join(h, ".bun", "bin")];
}
const firstExisting = (l: string[]) => l.find((p) => existsSync(p));

/** Node version managers (nvm, fnm, asdf, mise): their bin folders are often only on PATH in an interactive shell. */
export function nodeBinDirs(): string[] {
  const h = os.homedir();
  const versions = (root: string, sub: string[]) => {
    try {
      return readdirSync(root)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
        .map((v) => path.join(root, v, ...sub));
    } catch {
      return [];
    }
  };
  return [
    ...versions(path.join(h, ".nvm", "versions", "node"), ["bin"]),
    ...versions(path.join(h, ".fnm", "node-versions"), ["installation", "bin"]),
    ...versions(path.join(h, "Library", "Application Support", "fnm", "node-versions"), ["installation", "bin"]),
    path.join(h, ".asdf", "shims"),
    path.join(h, ".local", "share", "mise", "shims"),
  ];
}

/** Result of the last login-shell load (for the diagnostics): never contains variable values. */
export const shellEnvInfo: { tried: boolean; ok: boolean; error?: string } = { tried: false, ok: false };

/** macOS / Linux: ask the login shell (PATH from ~/.zshrc etc.). `name` is one of our fixed command names. */
export function shellWhich(name: string): string | undefined {
  if (WIN || !/^[\w.-]+$/.test(name)) return undefined;
  try {
    const out = execFileSync(process.env.SHELL || "/bin/zsh", ["-ilc", "command -v " + name], {
      encoding: "utf8",
      timeout: 8000,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, DISABLE_AUTO_UPDATE: "true" },
    });
    return out
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter((x) => x.startsWith("/") && existsSync(x))
      .pop();
  } catch {
    return undefined;
  }
}

/** Fixed places to look on macOS / Linux, in order. */
export function unixCandidates(name: string, extra: string[] = []): string[] {
  return [...new Set([...extra, ...[...unixBinDirs(), ...nodeBinDirs()].map((d) => path.join(d, name))])];
}

/** Make sure the folder of a found CLI is on PATH (npm CLIs start with `#!/usr/bin/env node`, node sits next to them). */
function onPath(exe: string): string {
  if (WIN) return exe;
  const dir = path.dirname(exe);
  const parts = (process.env.PATH ?? "").split(":");
  if (!parts.includes(dir)) process.env.PATH = [...parts.filter(Boolean), dir].join(":");
  return exe;
}

/** macOS / Linux lookup: PATH, then the login shell, then the fixed places (`extra` first). */
export function findUnix(name: string, extra: string[] = []): string | undefined {
  const p = which(name)[0] ?? shellWhich(name) ?? firstExisting(unixCandidates(name, extra));
  return p ? onPath(p) : undefined;
}

export const CODEX_APP_PATHS = () => [
  "/Applications/Codex.app/Contents/Resources/codex",
  path.join(os.homedir(), "Applications", "Codex.app", "Contents", "Resources", "codex"),
  "/Applications/Codex.app/Contents/Resources/app/bin/codex",
];
export const DSH_APP_PATHS = () =>
  ["/Applications", path.join(os.homedir(), "Applications")].flatMap((a) => [
    path.join(a, "DeepSeek Harness.app", "Contents", "Resources", "runtime", "cli", "bin", "dsh"),
    path.join(a, "DeepSeek Harness.app", "Contents", "Resources", "app", "runtime", "cli", "bin", "dsh"),
    path.join(a, "DeepSeekHarness.app", "Contents", "Resources", "runtime", "cli", "bin", "dsh"),
  ]);

// A found program is used only while it is still there: the Store moves Codex to a new versioned folder on every
// update, also while the app is running.
let codexCache: string | undefined;
let dshCache: string | undefined;

/** Until when a missing Codex is not looked for again (see findCodex). */
let codexAbsent = 0;

/** Forget found locations (after the 「程序路径」 setting changed). */
export function resetLocateCache(): void {
  codexCache = undefined;
  dshCache = undefined;
  codexAbsent = 0;
}

/** Everything that needs no search on Windows. */
function knownCodex(): string | undefined {
  if (codexCache && existsSync(codexCache)) return codexCache;
  codexCache = undefined;
  const override = process.env.CODEX_PATH;
  // A saved path into an old Store package means "the Store app", so look for its current folder instead.
  if (override && (existsSync(override) || !/[\\/]WindowsApps[\\/]OpenAI\.Codex_/i.test(override))) {
    if (!existsSync(override)) throw new Error(`CODEX_PATH points to a missing file: ${override}`);
    return (codexCache = onPath(override));
  }
  // Installed by the app (Settings → 智能体 → 安装): before anything else.
  const managed = managedCodex();
  return managed && (codexCache = managed);
}

// Ask Windows where the Codex app package is installed.
const STORE_QUERY = ["-NoProfile", "-NonInteractive", "-Command", "(Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation"];
const STORE_LIMITS = { encoding: "utf8", windowsHide: true, timeout: 20000 } as const;

/** The program in the folder Windows named, or one found without that answer. */
function windowsCodex(answer: string): string {
  const folder = answer.trim();
  if (folder) {
    const p = path.join(folder, "app", "resources", "codex.exe");
    if (existsSync(p)) return (codexCache = p);
  }
  // Fallback: scan WindowsApps for OpenAI.Codex_* (pick the newest by name).
  const root = "C:\\Program Files\\WindowsApps";
  try {
    const dirs = readdirSync(root).filter((d) => d.startsWith("OpenAI.Codex_")).sort().reverse();
    for (const d of dirs) {
      const p = path.join(root, d, "app", "resources", "codex.exe");
      if (existsSync(p)) return (codexCache = p);
    }
  } catch {
    /* WindowsApps is usually not listable; ignore */
  }
  // Last resort: codex on PATH.
  try {
    const out = execFileSync("where.exe", ["codex"], { encoding: "utf8", windowsHide: true }).split(/\r?\n/)[0]?.trim();
    if (out && existsSync(out)) return (codexCache = out);
  } catch {
    /* ignore */
  }
  throw new Error("Codex executable not found. Install the Codex app or set CODEX_PATH.");
}

export function locateCodex(): string {
  const known = knownCodex();
  if (known) return known;
  if (!WIN) {
    // macOS: codex on PATH (npm / Homebrew / nvm), the login shell, then the Codex app bundle.
    const p = findUnix("codex") ?? firstExisting(CODEX_APP_PATHS());
    if (p) return (codexCache = p);
    throw new Error("Codex executable not found. Install Codex (npm i -g @openai/codex, or the Codex app) or set CODEX_PATH.");
  }
  let answer = "";
  try {
    answer = execFileSync("powershell.exe", STORE_QUERY, STORE_LIMITS);
  } catch {
    /* look elsewhere */
  }
  return windowsCodex(answer);
}

/**
 * The same for a command of an API member. Windows can take 20 seconds to say that there is no Codex, and a
 * bridge that stands still that long loses its connection to the app. So it goes on meanwhile, and a
 * missing program is not searched for again with every command.
 */
export async function findCodex(): Promise<string> {
  const known = knownCodex();
  if (known) return known;
  if (!WIN) return locateCodex();
  if (Date.now() < codexAbsent) throw new Error("Codex executable not found.");
  const answer = await new Promise<string>((done) => execFile("powershell.exe", STORE_QUERY, STORE_LIMITS, (err, out) => done(err ? "" : out)));
  try {
    return windowsCodex(answer);
  } catch (e) {
    codexAbsent = Date.now() + 5 * 60_000;
    throw e;
  }
}

export function locateDsh(): string {
  if (dshCache && existsSync(dshCache)) return dshCache;
  dshCache = undefined;
  const override = process.env.DSH_PATH;
  if (override) {
    if (!existsSync(override)) throw new Error(`DSH_PATH points to a missing file: ${override}`);
    return (dshCache = onPath(override));
  }
  if (!WIN) {
    const p = findUnix("dsh", DSH_APP_PATHS());
    if (p) return (dshCache = p);
    throw new Error("dsh not found. Install DeepSeek Harness or set DSH_PATH.");
  }
  const local = process.env.LOCALAPPDATA ?? path.join(process.env.USERPROFILE ?? "", "AppData", "Local");
  const p = path.join(local, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd");
  if (existsSync(p)) return (dshCache = p);
  try {
    const out = execFileSync("where.exe", ["dsh"], { encoding: "utf8", windowsHide: true }).split(/\r?\n/)[0]?.trim();
    if (out && existsSync(out)) return (dshCache = out);
  } catch {
    /* ignore */
  }
  throw new Error("dsh not found. Install DeepSeek Harness or set DSH_PATH.");
}

/**
 * process.env plus user environment variables (HKCU\Environment) that were set after this
 * process started, e.g. an API key the user just added. Existing values are never replaced.
 * `secrets` = values of key/token-like variables, for scrubbing from logs. Values are never logged.
 */
export function freshUserEnv(): { env: NodeJS.ProcessEnv; secrets: string[] } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // (macOS: the app loads the login shell's environment at startup, see loginShellEnv)
  if (WIN) try {
    const out = execFileSync("reg.exe", ["query", "HKCU\\Environment"], { encoding: "utf8", windowsHide: true, timeout: 10000 });
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^\s{4}(\S+)\s+REG_SZ\s+(.+)$/);
      if (!m || /^path$/i.test(m[1]) || env[m[1]] !== undefined) continue;
      env[m[1]] = m[2].trim();
    }
  } catch {
    /* no registry access: use process.env as is */
  }
  const secrets = Object.entries(env)
    .filter(([k, v]) => /(KEY|TOKEN|SECRET|PASSWORD)/i.test(k) && v && v.length >= 8)
    .map(([, v]) => v!);
  return { env, secrets };
}

/**
 * Return DEEPSEEK_API_KEY from the process env, or read it from HKCU\Environment
 * (user env var set after this process started). The value is never logged.
 */
export function deepseekKey(): string | undefined {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  if (!WIN) return undefined;
  try {
    const out = execFileSync("reg.exe", ["query", "HKCU\\Environment", "/v", "DEEPSEEK_API_KEY"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
    });
    const m = out.match(/DEEPSEEK_API_KEY\s+REG_(?:EXPAND_)?SZ\s+(.+)/);
    return m?.[1]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * macOS: an app started from Finder / the Dock gets a minimal PATH and none of the variables set in
 * ~/.zshrc etc. Read the login shell's environment once (like fix-path) and fill in what is missing;
 * PATH is merged. Values are never logged.
 */
export function loginShellEnv(): void {
  if (WIN || process.env.MAO_SHELL_ENV_DONE) return;
  process.env.MAO_SHELL_ENV_DONE = "1";
  const shell = process.env.SHELL || "/bin/zsh";
  shellEnvInfo.tried = true;
  try {
    const mark = "__MAO_ENV__";
    const out = execFileSync(shell, ["-ilc", `printf '${mark}'; env -0; printf '${mark}'`], {
      encoding: "utf8",
      timeout: 8000,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, DISABLE_AUTO_UPDATE: "true" },
    });
    const body = out.split(mark)[1] ?? "";
    for (const kv of body.split("\0")) {
      const i = kv.indexOf("=");
      if (i <= 0) continue;
      const k = kv.slice(0, i);
      const v = kv.slice(i + 1);
      if (k === "PATH") {
        const have = new Set((process.env.PATH ?? "").split(":"));
        process.env.PATH = [...v.split(":").filter((p) => p && !have.has(p)), ...(process.env.PATH ?? "").split(":")].filter(Boolean).join(":");
      } else if (process.env[k] === undefined && !/^(_|SHLVL|PWD|OLDPWD)$/.test(k)) process.env[k] = v;
    }
    shellEnvInfo.ok = body.length > 0;
    if (!body) shellEnvInfo.error = "登录 shell 没有输出环境变量";
  } catch (e: any) {
    // no usable login shell: keep the environment as it is (only the error kind is kept, never output)
    shellEnvInfo.error = e?.code === "ETIMEDOUT" || e?.signal ? "登录 shell 超时（~/.zshrc 里可能有需要交互的命令）" : `登录 shell 启动失败（${e?.code ?? "退出码 " + (e?.status ?? "?")}）`;
  }
  // and the usual bin folders, in case the shell profile does not add them
  const have = new Set((process.env.PATH ?? "").split(":"));
  const extra = [...unixBinDirs(), ...nodeBinDirs().slice(0, 1)].filter((d) => !have.has(d) && existsSync(d));
  if (extra.length) process.env.PATH = [process.env.PATH, ...extra].filter(Boolean).join(":");
}

/** Kill a process and everything it started (Windows: taskkill /T; elsewhere: descendants via pgrep, then the process). */
export function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (WIN) {
    execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
    return;
  }
  const all: number[] = [];
  const walk = (p: number, depth: number) => {
    if (depth > 12) return;
    try {
      for (const c of execFileSync("/usr/bin/pgrep", ["-P", String(p)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).split(/\s+/).filter(Boolean).map(Number))
        walk(c, depth + 1);
    } catch {
      /* no children */
    }
    all.push(p);
  };
  walk(pid, 0);
  for (const p of all) {
    try {
      process.kill(p, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  setTimeout(() => {
    for (const p of all) {
      try {
        process.kill(p, "SIGKILL");
      } catch {
        /* gone */
      }
    }
  }, 3000).unref?.();
}

// ---------------------------------------------------------------- app-managed tools (Settings → 智能体 → 安装)
// The desktop app installs Node.js and npm CLIs into <userData>/tools (MAO_TOOLS_DIR): no admin rights,
// no system PATH changes. These folders are searched before anything else.

/** <userData>/tools, or "" outside the desktop app. */
export const toolsDir = () => process.env.MAO_TOOLS_DIR ?? "";

/** Folder of the managed Node.js (node.exe / bin/node). */
export function managedNodeDir(): string {
  const t = toolsDir();
  return t ? path.join(t, "node") : "";
}
export function managedNode(): string | undefined {
  const d = managedNodeDir();
  if (!d) return undefined;
  const p = WIN ? path.join(d, "node.exe") : path.join(d, "bin", "node");
  return existsSync(p) ? p : undefined;
}
/** npm's own entry script inside the managed Node.js. */
export function managedNpmCli(): string | undefined {
  const d = managedNodeDir();
  if (!d) return undefined;
  const p = WIN ? path.join(d, "node_modules", "npm", "bin", "npm-cli.js") : path.join(d, "lib", "node_modules", "npm", "bin", "npm-cli.js");
  return existsSync(p) ? p : undefined;
}
/** `npm install -g --prefix <this>` target. */
export function managedPrefix(): string {
  const t = toolsDir();
  return t ? path.join(t, "npm") : "";
}
/** node_modules of an npm prefix (Windows: <prefix>/node_modules, elsewhere <prefix>/lib/node_modules). */
export function managedModules(prefix = managedPrefix()): string {
  return prefix ? (WIN ? path.join(prefix, "node_modules") : path.join(prefix, "lib", "node_modules")) : "";
}
/** Folders to put in front of PATH for everything the app starts. */
export function managedBinDirs(): string[] {
  const n = managedNodeDir();
  const p = managedPrefix();
  if (!n || !p) return [];
  return WIN ? [p, n] : [path.join(p, "bin"), path.join(n, "bin")];
}
/** Prepend the managed bin folders to PATH (once). */
export function useManagedPath(env: NodeJS.ProcessEnv = process.env): void {
  const dirs = managedBinDirs();
  if (!dirs.length) return;
  const key = WIN ? (Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "Path") : "PATH";
  const sep = WIN ? ";" : ":";
  const cur = (env[key] ?? "").split(sep).filter(Boolean);
  const norm = (x: string) => (WIN ? x.toLowerCase() : x);
  const have = new Set(cur.map(norm));
  const add = dirs.filter((d) => !have.has(norm(d)));
  if (add.length) env[key] = [...add, ...cur].join(sep);
}

/**
 * Windows: turn off agy's own background updater for every agy started from here. At most every 15 minutes any
 * agy command starts a detached `agy --bg-updater`; it has no console, so the `agy --version` it runs gets a new
 * one and Windows Terminal flashes on screen (windowsHide only covers agy itself, not these grandchildren).
 * The desktop app updates agy instead (see updateAgyIfDue). agy accepts only "true" here, "1" is ignored.
 */
export function quietAgyUpdater(env: NodeJS.ProcessEnv = process.env): void {
  if (WIN) env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
}

/** Native binary of an npm package that ships per-platform optional packages (Codex). */
function nativeIn(pkgDir: string, platPkgs: string[], exe: string): string | undefined {
  for (const pp of platPkgs) {
    for (const root of [path.join(pkgDir, "node_modules", pp), path.join(path.dirname(path.dirname(pkgDir)), pp)]) {
      const vendor = path.join(root, "vendor");
      try {
        for (const triple of readdirSync(vendor)) {
          for (const p of [path.join(vendor, triple, "bin", exe), path.join(vendor, triple, "codex", exe)]) if (existsSync(p)) return p;
        }
      } catch {
        /* not there */
      }
    }
  }
  return undefined;
}

/** Codex installed by the app (its native binary, so it can be started without node). */
export function managedCodex(prefix = managedPrefix()): string | undefined {
  const m = managedModules(prefix);
  if (!m) return undefined;
  const pkg = path.join(m, "@openai", "codex");
  if (!existsSync(pkg)) return undefined;
  const plat = `${process.platform === "win32" ? "win32" : process.platform}-${process.arch}`;
  const native = nativeIn(pkg, [`@openai/codex-${plat}`], WIN ? "codex.exe" : "codex");
  if (native) return native;
  const shim = WIN ? undefined : path.join(prefix, "bin", "codex");
  return shim && existsSync(shim) ? shim : undefined;
}
/** Claude Code installed by the app (the npm package ships the native binary as bin/claude.exe). */
export function managedClaude(prefix = managedPrefix()): string | undefined {
  const m = managedModules(prefix);
  if (!m) return undefined;
  const p = path.join(m, "@anthropic-ai", "claude-code", "bin", "claude.exe");
  if (existsSync(p)) return p;
  const shim = WIN ? undefined : path.join(prefix, "bin", "claude");
  return shim && existsSync(shim) ? shim : undefined;
}
/** Gemini CLI installed by the app: the managed node + its bundle script. */
export function managedGemini(): { node: string; script: string } | undefined {
  const m = managedModules();
  const node = managedNode();
  if (!m || !node) return undefined;
  const script = path.join(m, "@google", "gemini-cli", "bundle", "gemini.js");
  return existsSync(script) ? { node, script } : undefined;
}

/** Where Google's own installer puts Antigravity CLI (`agy`): ~/.local/bin/agy, Windows %LOCALAPPDATA%\agy\bin\agy.exe. */
export function agyUserPath(): string {
  return WIN ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "agy", "bin", "agy.exe") : path.join(os.homedir(), ".local", "bin", "agy");
}
/**
 * Where the app installs Antigravity CLI: <userData>/tools/agy/agy(.exe) (no PATH or shell-profile changes).
 * Outside the desktop app (no tools folder): the user location.
 */
export function agyInstallPath(): string {
  const t = toolsDir();
  return t ? path.join(t, "agy", WIN ? "agy.exe" : "agy") : agyUserPath();
}
/** The copy the app installed, if there is one. */
export function managedAgy(): string | undefined {
  const t = toolsDir();
  const p = t ? agyInstallPath() : "";
  return p && existsSync(p) ? p : undefined;
}
/** Antigravity CLI: the app's own copy first, then Google's install location, then PATH. */
export function locateAgy(): string | undefined {
  const m = managedAgy();
  if (m) return m;
  const std = agyUserPath();
  if (existsSync(std)) return std;
  return WIN ? which("agy.exe")[0] : findUnix("agy");
}

/** Playwright MCP (browser tools for Claude) pinned by the app; installed with 设置 → 安装与登录 → 浏览器. */
export const BROWSER_MCP_PKG = "@playwright/mcp@0.0.86";
/** Where its browser (Chromium) is downloaded: inside the app's tools folder, not the user's cache. */
export function managedBrowsersDir(): string {
  const t = toolsDir();
  return t ? path.join(t, "ms-playwright") : "";
}
/** The installed browser tools: managed node + the MCP server script + a downloaded Chromium. */
export function managedBrowserMcp(): { node: string; script: string; browsers: string } | undefined {
  const m = managedModules();
  const node = managedNode();
  const browsers = managedBrowsersDir();
  if (!m || !node || !browsers) return undefined;
  const script = path.join(m, "@playwright", "mcp", "cli.js");
  if (!existsSync(script)) return undefined;
  try {
    if (!readdirSync(browsers).some((d) => /^chromium-\d+$/.test(d))) return undefined;
  } catch {
    return undefined;
  }
  return { node, script, browsers };
}
