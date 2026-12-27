// Login recovery for Codex and Claude Code.
// - Detects "not logged in" with the CLIs' own status commands (`codex login status`, `claude auth status`);
//   tokens are never read or logged.
// - The bridge requests a Codex login by writing data/auth/codex.json {state:"needed"}; this manager then runs
//   ONE `codex login` (it opens the browser OAuth page), polls the status, and marks it "ok" when done, which
//   lets the waiting delegation continue. Timeout / cancel are written back so the bridge stops waiting and
//   Claude can decide to reassign.
// - MAO_SIM_CODEX_LOGGED_OUT=<file> (tests): pretend Codex is logged out while that file exists, and do not
//   launch a real login (so the user's account is never touched).
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { shell } from "electron";
import { codexLoggedIn, readAuth, writeAuth, type AuthState } from "../../../../packages/bridge/src/auth";
import { locateCodex } from "../../../../packages/bridge/src/locate";
import { cliHealthy, splitArgs, type AgentDef } from "../../../../packages/bridge/src/registry";
import type { AuthInfo, AuthStatus } from "../shared/types";
import { DATA, locateClaude } from "./paths";

export const AUTH_DIR = path.join(DATA, "auth");
process.env.MAO_AUTH_DIR = AUTH_DIR; // used by the bridge helpers imported above
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const simulated = () => !!process.env.MAO_SIM_CODEX_LOGGED_OUT;

function claudeLoggedIn(): Promise<boolean> {
  const exe = locateClaude();
  if (!exe) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile(exe, ["auth", "status"], { windowsHide: true, timeout: 20000 }, (err, stdout) => {
      try {
        resolve(!!JSON.parse(stdout).loggedIn); // only this field is read
      } catch {
        resolve(!err);
      }
    });
  });
}

interface Flow {
  proc: ChildProcess | null;
  url?: string;
  startedAt: number;
  poll: NodeJS.Timeout;
  checking?: boolean;
}

export class AuthManager extends EventEmitter {
  info: AuthInfo = { codex: { state: "ok", at: 0 }, claude: { state: "ok", at: 0 } };
  private requestTimer: NodeJS.Timeout;
  private readonly enabled: () => boolean;
  private readonly bridgeBusy: () => boolean;
  private stopped = false;
  private flows: Partial<Record<string, Flow>> = {};
  /** Registry lookup for agents other than codex / claude (set by index.ts). */
  findAgent: (id: string) => AgentDef | undefined = () => undefined;

  private check(agent: string): Promise<boolean> {
    if (agent === "codex") return codexLoggedIn();
    if (agent === "claude") return claudeLoggedIn();
    const def = this.findAgent(agent);
    return def ? cliHealthy(def) : Promise.resolve(true);
  }

  constructor(enabled = () => true, bridgeBusy = () => true) {
    super();
    this.enabled = enabled;
    this.bridgeBusy = bridgeBusy;
    mkdirSync(AUTH_DIR, { recursive: true });
    // A stale "needed"/"logging_in" from a previous session: re-check below.
    this.requestTimer = setInterval(() => this.watchRequests(), 1500);
  }

  private set(agent: string, s: AuthStatus) {
    this.info = { ...this.info, [agent]: s };
    if (agent !== "claude") writeAuth(agent, { state: s.state === "simulated" ? "logging_in" : s.state === "signed_out" ? "cancelled" : s.state, reason: s.reason, at: s.at } as AuthState);
    this.emit("changed", this.info);
  }

  /** Is the program there at all? (No login flow / wait for a program that is not installed.) */
  private installed(agent: string): boolean {
    if (agent === "claude") return !!locateClaude();
    if (agent === "codex") {
      if (simulated()) return true;
      try {
        locateCodex();
        return true;
      } catch {
        return false;
      }
    }
    return true;
  }
  private missing(agent: string) {
    this.finish(agent, { state: "missing", reason: "未安装", at: Date.now() });
  }

  /** Startup check of both CLIs. */
  async checkAll(autoLogin = true) {
    if (!this.enabled()) return;
    for (const a of ["codex", "claude"]) await this.checkOne(a, autoLogin);
  }
  private async checkOne(agent: string, autoLogin = true) {
    if (!this.enabled()) return;
    if (!this.installed(agent)) return this.missing(agent);
    // MAO_NO_AUTO_LOGIN=1 (tests): never open a browser by itself; the card / banner offers 登录.
    const before = this.info[agent];
    const ok = await this.check(agent);
    if (this.stopped || !this.enabled() || this.info[agent] !== before || this.flows[agent]) return;
    if (ok) this.finish(agent, { state: "ok", at: Date.now() });
    else if (!autoLogin || process.env.MAO_NO_AUTO_LOGIN) this.finish(agent, { state: "cancelled", reason: "需要登录", at: Date.now() });
    else this.startLogin(agent, "需要登录");
  }

  /** The 「程序路径」 setting changed: re-check what was missing (or is missing now). */
  async recheckInstalled() {
    if (!this.enabled()) return;
    for (const a of ["codex", "claude"]) {
      const st = this.info[a]?.state;
      const now = this.installed(a);
      if (!now && st !== "missing") this.missing(a);
      else if (now && (st === "missing" || st === "timeout" || st === undefined)) await this.checkOne(a);
    }
  }

  /** The bridge asks for a Codex login by writing codex.json. */
  private watchRequests() {
    if (!this.enabled() || !this.bridgeBusy()) return;
    let files: string[] = [];
    try {
      files = readdirSync(AUTH_DIR).filter((f) => f.endsWith(".json"));
    } catch {
      return;
    }
    for (const f of files) {
      const id = f.slice(0, -5);
      if (id === "claude") continue;
      const s = readAuth(id);
      if (s?.state === "needed" && !this.flows[id]) this.startLogin(id, s.reason ?? "需要登录");
    }
  }

  /** Called when a Claude run failed in a way that looks like an auth problem. */
  async claudeMaybeLoggedOut() {
    if (!this.enabled()) return;
    const before = this.info.claude;
    if (this.flows.claude || before?.state === "signed_out" || !this.installed("claude")) return;
    if (!(await claudeLoggedIn()) && this.info.claude === before) this.startLogin("claude", "登录已失效");
  }

  startLogin(agent: string, reason: string) {
    if (!this.enabled()) return;
    if (this.stopped || this.flows[agent]) return; // only one login process per agent
    if (!this.installed(agent)) return this.missing(agent);
    let proc: ChildProcess | null = null;
    const flow: Flow = { proc: null, startedAt: Date.now(), poll: setInterval(() => this.pollFlow(agent), 3000) };
    this.flows[agent] = flow;
    if (agent === "codex" && simulated()) {
      this.set("codex", { state: "simulated", reason: `${reason}（模拟测试，未打开浏览器）`, at: Date.now() });
      return;
    }
    try {
      if (agent === "codex") proc = spawn(locateCodex(), ["login"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      else if (agent !== "claude") {
        const cmd = this.findAgent(agent)?.cli?.loginCmd?.trim();
        if (!cmd) throw new Error("这个智能体没有设置登录命令，请在设置里补上，或手动登录后点「重新登录」");
        const [exe, ...args] = splitArgs(cmd);
        proc = spawn(exe, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], shell: /\.(cmd|bat)$/i.test(exe) });
      } else {
        const exe = locateClaude();
        if (!exe) throw new Error(process.platform === "win32" ? "找不到 claude.exe" : "找不到 claude");
        proc = spawn(exe, ["auth", "login"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      }
    } catch (e: any) {
      this.finish(agent, { state: "timeout", reason: `无法启动登录：${e?.message ?? e}`, at: Date.now() });
      return;
    }
    flow.proc = proc;
    proc.on("error", (err) => {
      if (this.flows[agent] === flow) this.finish(agent, { state: "timeout", reason: "无法启动登录：" + err.message, at: Date.now() });
    });
    // Remember the login URL the CLI prints (only the URL; nothing else from its output is kept).
    const grabUrl = (d: Buffer) => {
      const m = String(d).match(/https?:\/\/[^\s"'<>]+/);
      if (this.flows[agent] === flow && m && !flow.url) {
        flow.url = m[0];
        this.set(agent, { ...this.info[agent], state: "logging_in", hasUrl: true });
      }
    };
    proc.stdout?.on("data", grabUrl);
    proc.stderr?.on("data", grabUrl);
    proc.on("exit", () => {
      if (this.flows[agent]?.proc === proc) flow.proc = null;
    });
    this.set(agent, { state: "logging_in", reason, at: Date.now(), hasUrl: false });
  }

  private async pollFlow(agent: string) {
    const flow = this.flows[agent];
    if (!flow || flow.checking) return;
    flow.checking = true;
    let ok = false;
    try {
      ok = await this.check(agent);
    } catch {
      // A transient status error should not end the user's login attempt.
    } finally {
      flow.checking = false;
    }
    if (this.flows[agent] !== flow) return;
    if (ok) return this.finish(agent, { state: "ok", at: Date.now() });
    if (Date.now() - flow.startedAt > LOGIN_TIMEOUT_MS) this.finish(agent, { state: "timeout", reason: "等待登录超时", at: Date.now() });
  }

  private finish(agent: string, s: AuthStatus) {
    const flow = this.flows[agent];
    if (flow) {
      clearInterval(flow.poll);
      try {
        flow.proc?.kill();
      } catch {
        /* ignore */
      }
      delete this.flows[agent];
    }
    this.set(agent, s);
  }

  /** "重新打开登录页": reopen the URL the CLI printed, or restart the login process. */
  reopen(agent: string) {
    const flow = this.flows[agent];
    if (flow?.url) {
      shell.openExternal(flow.url);
      return;
    }
    if (flow && !flow.proc && !(agent === "codex" && simulated())) {
      this.finish(agent, { ...this.info[agent], at: Date.now() });
    }
    if (!this.flows[agent]) this.startLogin(agent, this.info[agent].reason ?? "需要登录");
  }

  cancel(agent: string) {
    this.finish(agent, { state: "cancelled", reason: "已取消登录", at: Date.now() });
  }

  /** Retry after timeout / cancel. */
  retry(agent: string) {
    if (!this.flows[agent]) this.startLogin(agent, "需要登录");
  }

  /** 退出登录 (claude auth logout / codex logout). The CLI removes its own credentials; we never touch them. */
  async logout(agent: "claude" | "codex") {
    if (this.flows[agent]) this.finish(agent, { state: "cancelled", reason: "已取消登录", at: Date.now() });
    const exe = agent === "claude" ? locateClaude() : (() => {
      try {
        return locateCodex();
      } catch {
        return null;
      }
    })();
    if (!exe) return this.missing(agent);
    if (agent === "codex" && simulated()) return this.finish(agent, { state: "signed_out", reason: "已退出登录（模拟）", at: Date.now() });
    await new Promise<void>((resolve) => execFile(exe, agent === "claude" ? ["auth", "logout"] : ["logout"], { windowsHide: true, timeout: 30000 }, () => resolve()));
    const still = await this.check(agent);
    this.finish(agent, still ? { state: "ok", at: Date.now() } : { state: "signed_out", reason: "已退出登录", at: Date.now() });
  }

  /** 「独立登录」 was switched: another sign-in counts from now on. Never opens a browser by itself. */
  async homeChanged(agent: "claude" | "codex") {
    if (!this.installed(agent)) return this.missing(agent);
    this.finish(agent, { state: "cancelled", reason: "需要登录", at: Date.now() });
    await this.checkOne(agent, false);
  }

  /** 登录 / 重新登录 from Settings. 重新登录 signs out first (a logged-in CLI would finish its login at once). */
  async login(agent: "claude" | "codex", relogin: boolean) {
    if (relogin) await this.logout(agent);
    else if (await this.check(agent)) return this.finish(agent, { state: "ok", at: Date.now() });
    if (this.flows[agent]) return this.reopen(agent);
    this.startLogin(agent, relogin ? "重新登录" : "需要登录");
  }

  suspend() {
    for (const agent of Object.keys(this.flows)) this.cancel(agent);
  }

  stopAll() {
    this.stopped = true;
    clearInterval(this.requestTimer);
    for (const a of Object.keys(this.flows)) {
      const f = this.flows[a];
      delete this.flows[a];
      if (f) {
        clearInterval(f.poll);
        try {
          f.proc?.kill();
        } catch {
          /* ignore */
        }
      }
    }
  }
}

export const authFileExists = () => existsSync(path.join(AUTH_DIR, "codex.json"));
