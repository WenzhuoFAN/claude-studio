// 「独立登录」: Claude Code and Codex can keep a sign-in of their own for this app. Both programs keep their
// credentials with their settings folder (CLAUDE_CONFIG_DIR / CODEX_HOME; on macOS Claude Code names its keychain
// entry after that folder), so a folder inside the app's data is a separate account. Everything the app starts
// inherits the variables. The usual folder's sessions, skills and rules are linked and its settings copied, so
// only the account differs. Credentials are never read or copied.
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LoginId, Settings } from "../shared/types";
import { USER_DIR } from "./paths";

const WIN = process.platform === "win32";

interface Home {
  /** the variable that names the program's settings folder */
  env: string;
  folder: string;
  /** folders used together with the usual one; the sessions let older conversations go on */
  links: string[];
  /** settings copied from the usual folder whenever they differ */
  copies: RegExp;
  /** variables that would sign in with something else than the account of this folder */
  overrides: string[];
}

const HOMES: Record<LoginId, Home> = {
  claude: {
    env: "CLAUDE_CONFIG_DIR",
    folder: ".claude",
    links: ["projects", "skills", "agents", "commands", "plugins", "rules", "output-styles"],
    copies: /^(settings\.json|[^.].*\.md)$/i,
    overrides: [
      "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_SECURESTORAGE_CONFIG_DIR",
    ],
  },
  codex: {
    env: "CODEX_HOME",
    folder: ".codex",
    // Windows: the sandbox accounts exist once per computer, two folders must not set them up against each other
    links: ["sessions", "archived_sessions", "skills", "prompts", "rules", "plugins", ...(WIN ? [".sandbox", ".sandbox-bin", ".sandbox-secrets"] : [])],
    copies: /^(.*\.toml|hooks\.json|[^.].*\.md)$/i,
    overrides: ["CODEX_API_KEY", "CODEX_ACCESS_TOKEN"],
  },
};
export const LOGIN_IDS = Object.keys(HOMES) as LoginId[];

export const ownHome = (id: LoginId) => path.join(USER_DIR, "logins", id);

/** The environment's own values, taken before the first change. */
let original: Record<string, string | undefined> | null = null;
function environment() {
  if (original) return original;
  original = Object.fromEntries(LOGIN_IDS.flatMap((id) => [HOMES[id].env, ...HOMES[id].overrides]).map((k) => [k, process.env[k]]));
  // Restarted by its own updater, the app inherits what it had set.
  for (const id of LOGIN_IDS) {
    const { env } = HOMES[id];
    if (original[env] && path.resolve(original[env]!) === ownHome(id)) original[env] = undefined;
  }
  return original;
}
const usualHome = (id: LoginId) => environment()[HOMES[id].env] || path.join(os.homedir(), HOMES[id].folder);

function link(from: string, to: string) {
  mkdirSync(to, { recursive: true });
  const old = lstatSync(from, { throwIfNoEntry: false });
  if (old) {
    // a real folder holds something of its own: keep it
    if (!old.isSymbolicLink() || path.resolve(readlinkSync(from)) === path.resolve(to)) return;
    rmSync(from); // the link only
  }
  symlinkSync(to, from, WIN ? "junction" : "dir");
}

/** Claude Code's settings can carry a key or another service. Those belong to the usual sign-in. */
function claudeSettings(text: string): string {
  const s = JSON.parse(text.replace(/^\uFEFF/, ""));
  delete s.apiKeyHelper;
  if (s.env && typeof s.env === "object") for (const k of HOMES.claude.overrides) delete s.env[k];
  return JSON.stringify(s, null, 2);
}

function copySettings(id: LoginId, own: string, usual: string) {
  const wanted = readdirSync(usual, { withFileTypes: true }).filter((f) => !f.isDirectory() && HOMES[id].copies.test(f.name)).map((f) => f.name);
  for (const f of readdirSync(own)) if (HOMES[id].copies.test(f) && !wanted.includes(f)) rmSync(path.join(own, f), { force: true });
  for (const f of wanted) {
    try {
      let next = readFileSync(path.join(usual, f), "utf8");
      if (id === "claude" && f.toLowerCase() === "settings.json") next = claudeSettings(next);
      const file = path.join(own, f);
      let now: string | undefined;
      try {
        now = readFileSync(file, "utf8");
      } catch {
        /* not there yet */
      }
      if (now === next) continue;
      writeFileSync(file + ".tmp", next, { mode: 0o600 });
      renameSync(file + ".tmp", file);
    } catch (e) {
      // half-written or unreadable: the last copy stays
      console.warn("[login] 无法复制 " + f, (e as Error)?.message);
    }
  }
}

/** Make the folder ready. Throws when the account could not be kept apart or older conversations would be lost. */
export function prepareLoginHome(id: LoginId): void {
  const own = ownHome(id);
  const usual = usualHome(id);
  mkdirSync(own, { recursive: true, mode: 0o700 });
  mkdirSync(usual, { recursive: true });
  const [sessions, ...others] = HOMES[id].links;
  link(path.join(own, sessions), path.join(usual, sessions));
  for (const name of others) {
    try {
      link(path.join(own, name), path.join(usual, name));
    } catch (e) {
      console.warn("[login] 无法共用 " + name, (e as Error)?.message);
    }
  }
  copySettings(id, own, usual);
}

/** Point this process, and so everything it starts, at the sign-ins chosen in the settings. */
export function applyLoginHomes(s: Pick<Settings, "ownLogins">): void {
  const env = environment();
  for (const id of LOGIN_IDS) {
    const { env: name, overrides } = HOMES[id];
    const own = !!s.ownLogins?.[id];
    if (own) {
      try {
        prepareLoginHome(id);
      } catch (e) {
        // Never fall back to the usual account by itself: work would run on the wrong one.
        console.warn("[login] 无法更新独立登录的文件夹", (e as Error)?.message);
      }
    }
    const values = { ...Object.fromEntries(overrides.map((k) => [k, own ? undefined : env[k]])), [name]: own ? ownHome(id) : env[name] };
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** For programs that get a list of variables instead of the whole environment (the bridge under Codex). */
export const loginHomeEnv = (): Record<string, string> =>
  Object.fromEntries(LOGIN_IDS.map((id) => HOMES[id].env).filter((k) => process.env[k]).map((k) => [k, process.env[k]!]));
