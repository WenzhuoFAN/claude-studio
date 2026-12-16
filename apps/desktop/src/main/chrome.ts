// 「我的 Chrome」: Claude Code's Claude in Chrome (`claude --chrome`) lets the lead work in the user's own Chrome —
// the tabs and windows they prepared, their sign-ins — through Anthropic's Chrome extension.
// macOS detects the integration using the native-messaging manifest alone. Listing profiles can prompt for access.
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Settings } from "../shared/types";

const HOST = "com.anthropic.claude_code_browser_extension";
const KNOWN_IDS = ["fcoeoabgfenejglbffodgkkbkcdhcgfn"];
export const CHROME_EXTENSION_URL = "https://claude.ai/chrome";

function chromeDirs(): string[] {
  const h = os.homedir();
  if (process.platform === "darwin") return ["Google/Chrome", "Google/Chrome Beta", "Chromium", "Microsoft Edge"].map((d) => path.join(h, "Library", "Application Support", d));
  if (process.platform === "win32") {
    const l = process.env.LOCALAPPDATA ?? path.join(h, "AppData", "Local");
    return [path.join(l, "Google", "Chrome", "User Data"), path.join(l, "Microsoft", "Edge", "User Data")];
  }
  return [path.join(h, ".config", "google-chrome"), path.join(h, ".config", "chromium")];
}

/** extension ids the host manifest allows (chrome-extension://<id>/) */
function hostIds(manifest: string): string[] {
  try {
    const j = JSON.parse(readFileSync(manifest, "utf8"));
    return (j.allowed_origins ?? []).map((o: string) => o.match(/^chrome-extension:\/\/([a-p]{32})/)?.[1]).filter(Boolean);
  } catch {
    return [];
  }
}

function winHostManifest(): Promise<string | null> {
  return new Promise((resolve) =>
    execFile("reg", ["query", `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST}`, "/ve"], { windowsHide: true, timeout: 5000 }, (err, out) => {
      if (err) return resolve(null);
      const m = String(out).match(/REG_SZ\s+(.+)\s*$/m);
      resolve(m ? m[1].trim() : null);
    }),
  );
}

export interface ChromeInfo {
  /** the native-messaging host is registered (Claude Code can reach the extension) */
  host: boolean;
  /** the Claude extension was found in a Chrome profile on a platform that checks profiles */
  extension: boolean;
}

let cache: { at: number; v: ChromeInfo } | null = null;

export async function chromeInfo(mode: Settings["browserMode"], fresh = false): Promise<ChromeInfo> {
  if (mode === "isolated") return { host: false, extension: false };
  if (!fresh && cache && Date.now() - cache.at < 60_000) return cache.v;
  const dirs = chromeDirs();
  const filename = `${HOST}.json`;
  if (process.platform === "darwin") {
    const host = ["/Library/Google/Chrome", "/Library/Application Support/Chromium", ...dirs].some((d) => existsSync(path.join(d, "NativeMessagingHosts", filename)));
    const v = { host, extension: false };
    cache = { at: Date.now(), v };
    return v;
  }
  let manifest: string | null = null;
  if (process.platform === "win32") manifest = await winHostManifest();
  else
    for (const d of dirs) {
      const f = path.join(d, "NativeMessagingHosts", filename);
      if (existsSync(f)) {
        manifest = f;
        break;
      }
    }
  const ids = [...new Set([...(manifest ? hostIds(manifest) : []), ...KNOWN_IDS])];
  let extension = false;
  for (const d of dirs) {
    let profiles: string[] = [];
    try {
      profiles = readdirSync(d).filter((p) => p === "Default" || /^Profile \d+$/.test(p));
    } catch {
      continue;
    }
    if (profiles.some((p) => ids.some((id) => existsSync(path.join(d, p, "Extensions", id))))) {
      extension = true;
      break;
    }
  }
  const v = { host: !!manifest && existsSync(manifest), extension };
  cache = { at: Date.now(), v };
  return v;
}
export const chromeCached = (): ChromeInfo | null => cache?.v ?? null;
/**
 * Claude in Chrome was discovered through its host registration or installed extension.
 */
export const chromeReady = (c: ChromeInfo | null) => !!c && (c.host || c.extension);

/**
 * 「检测连接」: ask Claude Code (smallest model, one tool call) how many Chrome windows its extension has
 * connected right now. Only on the user's click; returns null when it could not tell.
 */
export function chromeConnected(claude: string, cwd: string): Promise<number | null> {
  return new Promise((resolve) => {
    const args = ["-p", "--chrome", "--model", "haiku", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--permission-mode", "dontAsk", "--allowedTools", "mcp__claude-in-chrome__list_connected_browsers", "--output-format", "json",
      "Call mcp__claude-in-chrome__list_connected_browsers once. Reply with only the number of connected browsers as digits, or -1 if the call failed."];
    execFile(claude, args, { cwd, windowsHide: true, timeout: 120_000, encoding: "utf8", maxBuffer: 4 << 20 }, (err, out) => {
      if (err && !out) return resolve(null);
      try {
        const n = Number(String(JSON.parse(String(out)).result ?? "").match(/-?\d+/)?.[0]);
        resolve(Number.isFinite(n) && n >= 0 ? n : null);
      } catch {
        resolve(null);
      }
    });
  });
}
