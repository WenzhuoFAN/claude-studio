import { readFileSync, realpathSync } from "node:fs";
import { writePrivateJson } from "./profileStorage";
import type { Updater } from "./updater";

export interface InstallGrant {
  projectId: string;
  owner: string;
  revision: number;
  version: string;
  commit: string;
  sha512: string;
}
type Ticket = {
  grant: InstallGrant;
  state: "waiting" | "installing" | "installed" | "cancelled" | "error";
  message: string;
  blockedVersion?: string;
  before?: { exe: string; inventory: string[] };
};
type Status = { state: Ticket["state"] | "verifying"; version: string; message: string; remainingSec?: number };
interface Options {
  updater: Pick<Updater, "status" | "on" | "off" | "setInstallGuard" | "quitting" | "matches" | "verify" | "check" | "install">;
  file: string;
  busy: () => boolean;
  valid: (grant: InstallGrant) => boolean;
  /** Does a project's release plan approve this version itself? click: the user asks for it right now. */
  managed?: (version: string | undefined, click: boolean) => boolean;
  inventory: () => string[];
  changed: () => void;
  now?: () => number;
}
const compare = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
const quietMs = 30_000;
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 240);

/** The Mac updater may give ClaudeStudio.app its current name and leaves a link behind: still the same copy. */
function sameExe(before: string) {
  if (before === process.execPath) return true;
  try {
    return process.platform === "darwin" && realpathSync(before) === realpathSync(process.execPath);
  } catch {
    return false;
  }
}

function checkGrant(g: InstallGrant) {
  if (!g?.projectId || !g.owner || !Number.isSafeInteger(g.revision) || g.revision < 0 ||
    !/^\d+\.\d+\.\d+$/.test(g.version) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(g.commit) ||
    !/^[A-Za-z0-9+/]{86}==$/.test(g.sha512) || Buffer.from(g.sha512, "base64").toString("base64") !== g.sha512)
    throw new Error("安装授权缺少项目、账号、版本、提交或安装包摘要");
}

/** One machine-wide handoff. Only durable authorization survives a restart, never elapsed quiet time. */
export class IdleUpdate {
  private opts: Options;
  private ticket?: Ticket;
  private view?: Status;
  private clock?: ReturnType<typeof setInterval>;
  private started = false;
  private loaded = false;
  private corrupt = false;
  private since?: number;
  private checking?: Ticket;
  private nextDownload = 0;
  private locked = false;
  private preparing = 0;

  constructor(options: Options) {
    this.opts = options;
  }

  get installing() { return this.locked; }

  /** File pickers and asynchronous draft copies precede RunManager.start/send. */
  async prepare<T>(operation: () => Promise<T>): Promise<T> {
    if (this.locked || this.opts.updater.quitting) throw new Error("工作室正在更新或退出");
    this.preparing++;
    try {
      this.activity();
      return await operation();
    } finally {
      this.preparing--;
      this.activity();
    }
  }

  start() {
    if (this.started) return;
    this.started = true;
    try {
      const t: Ticket = JSON.parse(readFileSync(this.opts.file, "utf8"));
      checkGrant(t.grant);
      if (!["waiting", "installing", "installed", "cancelled", "error"].includes(t.state)) throw new Error("安装记录无效");
      this.ticket = t;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.corrupt = true;
    }
    this.guard();
    this.opts.updater.on("changed", this.activity);
    this.activity();
  }

  /** Called only after the main window has actually loaded. */
  ready() {
    if (this.loaded) return;
    this.loaded = true;
    const t = this.ticket;
    if (t?.state === "installing" && !this.locked) {
      try {
        if (!t.before || !sameExe(t.before.exe) || this.opts.updater.status.current !== t.grant.version)
          throw new Error("重启后应用路径或实际版本与安装记录不一致");
        const after = new Set(this.opts.inventory());
        if (!t.before.inventory.every((id) => after.has(id))) throw new Error("重启后未找到全部项目和对话，请检查账号及本机数据");
        this.finish("installed", "已从原路径启动新版本，项目和对话已保留");
      } catch (e) {
        this.finish("error", reason(e));
      }
    }
    this.activity();
  }

  stop() {
    this.opts.updater.off("changed", this.activity);
    this.started = this.loaded = false;
    clearInterval(this.clock);
    this.clock = undefined;
    this.reset();
  }

  status(projectId: string, owner?: string): Status | undefined {
    const grant = this.ticket?.grant;
    return grant?.projectId === projectId && (owner === undefined || owner === grant.owner) ? this.view : undefined;
  }

  private guard() {
    this.opts.updater.setInstallGuard((version) => this.protects(version), (version) => this.holds(version));
  }

  /** May the user's own click install this version? Only a version that
   * 控制中心 can approve is held back for it. A cancelled approval, a damaged
   * record or a release made another way must never leave the user stuck. */
  holds(version?: string) {
    const state = this.ticket?.state;
    if (!this.corrupt && (state === "waiting" || state === "installing")) return true;
    try {
      return this.opts.managed?.(version, true) ?? false;
    } catch {
      return false;
    }
  }

  /** Nothing is installed silently here. Also consulted on quit, even when no project is selected or the owner signed out. */
  protects(version?: string) {
    const t = this.ticket;
    if (this.corrupt || t?.state === "waiting" || t?.state === "installing") return true;
    if (t && t.state !== "installed" && (!version || version === t.grant.version || version === t.blockedVersion)) return true;
    try {
      return this.opts.managed?.(version, false) ?? false;
    } catch {
      return true;
    }
  }

  authorize(g: InstallGrant) {
    checkGrant(g);
    if (this.locked || this.opts.updater.quitting) throw new Error("工作室正在更新或退出");
    if (this.opts.valid(g) !== true) throw new Error("安装授权已失效");
    const previous = this.ticket?.grant;
    if (compare(g.version, this.opts.updater.status.current) <= 0 || (previous && compare(g.version, previous.version) < 0))
      throw new Error("无法安装旧版本或当前版本");
    if (previous?.version === g.version && (previous.sha512 !== g.sha512 || previous.commit !== g.commit))
      throw new Error("同一版本的发布提交或安装包已变化");
    if (previous && previous.version === g.version && previous.revision === g.revision && previous.owner === g.owner &&
      previous.projectId === g.projectId && this.ticket?.state === "waiting") return;
    const ticket: Ticket = { grant: { ...g }, state: "waiting", message: "已发布 · 等待本机空闲" };
    writePrivateJson(this.opts.file, ticket);
    this.ticket = ticket;
    this.corrupt = false;
    this.reset();
    this.nextDownload = 0;
    this.guard();
    this.activity();
  }

  cancel(projectId: string, owner?: string) {
    if (this.status(projectId, owner) && this.ticket?.state === "waiting")
      this.finish("cancelled", "已取消等待安装");
  }

  private reset() {
    this.since = this.checking = undefined;
  }

  private finish(state: "installed" | "cancelled" | "error", message: string) {
    const ticket = this.ticket!;
    this.locked = false;
    this.reset();
    this.ticket = { grant: ticket.grant, state, message, blockedVersion: this.opts.updater.status.version };
    try {
      writePrivateJson(this.opts.file, this.ticket);
    } catch (e) {
      this.corrupt = true;
      this.ticket.state = "error";
      this.ticket.message = "无法保存安装记录，请检查本机存储。" + reason(e);
    }
    this.activity();
  }

  private display(state: Status["state"], message: string, remainingSec?: number) {
    const version = this.ticket!.grant.version;
    const v = this.view;
    if (v?.version === version && v.state === state && v.message === message && v.remainingSec === remainingSec) return;
    this.view = { state, version, message, remainingSec };
    this.opts.changed();
  }

  private eligible(t: Ticket, now: number) {
    const u = this.opts.updater;
    const { state, version } = u.status;
    if (!this.loaded || u.quitting) return false;
    if (compare(u.status.current, t.grant.version) >= 0) {
      this.finish("cancelled", "本机已在运行此版本或更新版本");
      return false;
    }
    if (this.opts.valid(t.grant) !== true) {
      this.finish("cancelled", "项目、账号或安装授权已变化，等待已取消");
      return false;
    }
    if (version && compare(version, t.grant.version) > 0) {
      this.finish("error", "检测到其他版本，请重新确认发布与安装授权");
      return false;
    }
    if (version === t.grant.version && state === "available") {
      this.finish("error", u.status.reason ?? "本机无法自动安装此更新");
      return false;
    }
    if (version === t.grant.version && state === "ready") {
      if (u.matches(t.grant)) return !this.preparing && this.opts.busy() === false;
      this.finish("error", "安装包摘要与发布授权不一致");
    } else if (state !== "downloading" && state !== "checking" && now >= this.nextDownload) {
      this.nextDownload = now + 60_000;
      void u.check();
    }
    return false;
  }

  /** Frequent run events and the timer share this path. Busy/unknown resets, idle events do not. */
  activity = () => {
    const t = this.ticket;
    if (!this.started || !t) return;
    if (t.state !== "waiting") {
      clearInterval(this.clock);
      this.clock = undefined;
      if (this.locked && this.opts.updater.status.state === "error") return this.finish("error", this.opts.updater.status.error ?? "安装失败");
      return this.display(t.state, t.message);
    }
    this.clock ??= setInterval(this.activity, 1000).unref();
    const now = this.opts.now?.() ?? performance.now();
    let allowed = false;
    try {
      allowed = this.eligible(t, now);
    } catch { /* Missing local task or account state is never evidence of idleness. */ }
    if (this.ticket !== t) return;
    if (!allowed) {
      this.reset();
      return this.display("waiting", t.message);
    }
    this.since ??= now;
    const remaining = this.since + quietMs - now;
    if (remaining > 0) return this.display("waiting", t.message, Math.ceil(remaining / 1000));
    if (this.checking) return;
    // Give every verification its own identity so a brief intervening task
    // permanently invalidates that attempt, including its late errors.
    this.checking = { ...t };
    void this.verify(this.checking);
  };

  private async verify(attempt: Ticket) {
    const { updater } = this.opts;
    this.display("verifying", "正在复核安装包和本机任务");
    try {
      await updater.verify(attempt.grant);
      if (this.checking !== attempt) return;
      const before = { exe: process.execPath, inventory: this.opts.inventory() };
      this.activity();
      if (this.checking !== attempt) return;
      // Final check, admission lock and durable handoff are one synchronous
      // main-process operation. Never call out to a renderer between them.
      this.locked = true;
      this.ticket = { ...attempt, before, state: "installing", message: "正在安装，重启后核对版本和本机数据" };
      writePrivateJson(this.opts.file, this.ticket);
      if (!updater.install(attempt.grant)) throw new Error(updater.status.reason ?? updater.status.error ?? "无法启动安装程序");
      this.activity();
    } catch (e) {
      if (this.checking === attempt) this.finish("error", reason(e));
    }
  }
}
