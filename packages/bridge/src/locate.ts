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
  return [path.join(h, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", path.join(h, ".npm-global", "bin"), path.join(h, ".volta", "bin"), path.join(h, ".bun", "bin")];
}
const firstExisting = (l: string[]) => l.find((p) => existsSync(p));

let codexCache: string | undefined;
let dshCache: string | undefined;

export function locateCodex(): string {
  if (codexCache) return codexCache;
  const override = process.env.CODEX_PATH;
  if (override) {
    if (!existsSync(override)) throw new Error(`CODEX_PATH points to a missing file: ${override}`);
    return (codexCache = override);
  }
  if (!WIN) {
    // macOS: codex on PATH (npm / Homebrew), then the Codex app bundle.
    const p =
      which("codex")[0] ??
      firstExisting([
        ...unixBinDirs().map((d) => path.join(d, "codex")),
        "/Applications/Codex.app/Contents/Resources/codex",
        path.join(os.homedir(), "Applications", "Codex.app", "Contents", "Resources", "codex"),
      ]);
    if (p) return (codexCache = p);
    throw new Error("Codex executable not found. Install Codex (npm i -g @openai/codex, or the Codex app) or set CODEX_PATH.");
  }
  // 1) Ask Windows where the Codex app package is installed.
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "(Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation"],
      { encoding: "utf8", windowsHide: true, timeout: 20000 },
    ).trim();
    if (out) {
      const p = path.join(out, "app", "resources", "codex.exe");
      if (existsSync(p)) return (codexCache = p);
    }
  } catch {
    /* fall through */
  }
  // 2) Fallback: scan WindowsApps for OpenAI.Codex_* (pick the newest by name).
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
  // 3) Last resort: codex on PATH.
  try {
    const out = execFileSync("where.exe", ["codex"], { encoding: "utf8", windowsHide: true }).split(/\r?\n/)[0]?.trim();
    if (out && existsSync(out)) return (codexCache = out);
  } catch {
    /* ignore */
  }
  throw new Error("Codex executable not found. Install the Codex app or set CODEX_PATH.");
}

export function locateDsh(): string {
  if (dshCache) return dshCache;
  const override = process.env.DSH_PATH;
  if (override) {
    if (!existsSync(override)) throw new Error(`DSH_PATH points to a missing file: ${override}`);
    return (dshCache = override);
  }
  if (!WIN) {
    const p =
      which("dsh")[0] ??
      firstExisting([
        ...unixBinDirs().map((d) => path.join(d, "dsh")),
        "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
        path.join(os.homedir(), "Applications", "DeepSeek Harness.app", "Contents", "Resources", "runtime", "cli", "bin", "dsh"),
      ]);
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
  } catch {
    /* no usable login shell: keep the environment as it is */
  }
  // and the usual bin folders, in case the shell profile does not add them
  const have = new Set((process.env.PATH ?? "").split(":"));
  const extra = unixBinDirs().filter((d) => !have.has(d) && existsSync(d));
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
