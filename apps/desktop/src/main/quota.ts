// Subscription quota and API balances. Sources:
//  - Claude:   Claude Code's `get_usage` control request, and `rate_limit_event` lines while a conversation runs
//  - Codex:    `codex app-server` JSON-RPC `account/rateLimits/read` (primary = short window, secondary = weekly)
//  - Gemini:   `agy usage --json` (Antigravity CLI; "Gemini Models" group: 5-hour and weekly remaining fraction)
//  - DeepSeek: GET https://api.deepseek.com/user/balance (official API, Bearer DEEPSEEK_API_KEY; key never logged)
// Only built-ins are cached in <userData>/data/quota.json for startup.
import { spawn } from "node:child_process";
import os from "node:os";
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import type { AgentDef, ApiBalance, Quota, QuotaWindow, SubQuota } from "../shared/types";
import { deepseekKey, locateAgy, locateCodex } from "../../../../packages/bridge/src/locate";
import { agyUsage } from "./antigravity";
import { claudeUsage } from "./claudeUsage";
import { locateClaude } from "./paths";
import { profileFile, profileIsGuest } from "./profileStorage";
import { balanceProvider } from "../shared/providers";
import type { AgentStore } from "./agents";
import { fetchFunds, fetchPacks } from "./balances";
import { fetchApiModels } from "./modelCatalog";
import { glmCatalog, glmPackPriority, glmSpent } from "../shared/glm";
import { APP_NAME } from "../shared/brand";

export { parseAgyUsage } from "./antigravity";

const statMtime = (f: string) => {
  try {
    return statSync(f).mtimeMs;
  } catch {
    return 0;
  }
};

const file = () => profileFile("quota.json");
const demoMode = () => process.env.MAO_DEMO_MODE === "1" || profileIsGuest();
/** Codex's sign-in file: only its modification time is looked at (a new login = another account maybe). */
const codexAuthFile = () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "auth.json");
/** A Codex reading older than this is not trusted for "used up" (the account may have changed, the window reset). */
export const CODEX_FRESH_MS = 15 * 60 * 1000;

/** The timer may already be queued when Electron tears down the renderer. */
export function shownRefreshMinutes(
  window: Pick<BrowserWindow, "isDestroyed" | "isVisible" | "isMinimized" | "isFocused"> | null,
  reset: boolean,
  attempts: number,
) {
  if (!window || window.isDestroyed()) return Infinity;
  if (reset && attempts < 3 && window.isVisible() && !window.isMinimized()) return 1;
  return window.isFocused() ? 5 : Infinity;
}

/** One of its windows was reset since it was read, so that number is not shown any more. */
const expired = (q?: SubQuota) => [q?.short, q?.weekly].some((w) => !!w?.resetsAt && w.resetsAt <= Date.now());

const API_REFRESH_MS = 60_000;
// BigModel can still report the pre-call balance for several seconds.
const GLM_SETTLEMENT_MS = 15_000;
interface AccountCheck {
  config: AgentDef["openai"];
  request: AbortController;
  funds?: Promise<void>;
  packs?: Promise<void>;
  catalog?: Promise<void>;
  catalogDue?: number;
  consumption?: number;
  prepareUntil?: number;
  settlement?: ReturnType<typeof setTimeout>;
}

function cancelCheck(account: AccountCheck) {
  clearTimeout(account.settlement);
  account.request.abort();
}

export class QuotaTracker extends EventEmitter {
  q: Quota = {};
  private cancelCodex?: () => void;
  private codexPending?: Promise<void>;
  /** Limits that a command line tool reads: when last, and the reading that goes on. */
  private tried: { claude?: number; gemini?: number } = {};
  private reading: { claude?: Promise<void>; gemini?: Promise<void> } = {};
  private balanceRequest?: { controller: AbortController; key: string; done: Promise<void> };
  private readonly pending = new Map<string, number>();

  private readonly agents?: Pick<AgentStore, "all" | "keyForEndpoint">;
  private readonly accounts = new Map<string, AccountCheck>();

  constructor(agents?: Pick<AgentStore, "all" | "keyForEndpoint">) {
    super();
    this.agents = agents;
    if (demoMode()) return;
    try {
      if (existsSync(file())) {
        const cached: Quota | null = JSON.parse(readFileSync(file(), "utf8"));
        for (const id of ["claude", "codex", "gemini"] as const) {
          const q = cached?.[id];
          if (!q?.at) continue;
          delete q.failed;
          if (Number.isFinite(q.at) && [q.short, q.weekly].every((w) => !w || (Number.isFinite(w.usedPercent) && Number.isFinite(w.resetsAt)))) this.q[id] = q;
        }
        const d = cached?.deepseek;
        if (d && Number.isFinite(d.at) && Array.isArray(d.balances) && d.balances.every((b) => typeof b?.currency === "string" && typeof b.total === "string"))
          this.q.deepseek = d;
      }
    } catch {
      this.q = {};
    }
    // a reading from another (or no longer) signed-in account is dropped
    if (this.q.codex && this.q.codex.acct !== statMtime(codexAuthFile())) delete this.q.codex;
    this.codexAcct = statMtime(codexAuthFile());
  }

  private codexAcct = 0;
  private profileGeneration = 0;

  /** Invalidate every in-flight result before loading another account. */
  resetForProfile() {
    this.profileGeneration++;
    this.cancelCodex?.();
    this.codexAcct = demoMode() ? 0 : statMtime(codexAuthFile());
    this.tried = {};
    this.reading = {};
    this.balanceRequest?.controller.abort();
    this.pending.clear();
    this.balanceRequest = undefined;
    for (const account of this.accounts.values()) cancelCheck(account);
    this.accounts.clear();
    this.q = {};
    this.changed("apiBalances");
  }
  /**
   * Every 20 s: was Codex signed in again (another ChatGPT account)? Then the old numbers go at once and
   * fresh ones are read; `onSwitch` lets the member status forget a usage limit noted for the old account.
   */
  watchCodexAccount(onSwitch: () => void) {
    // The app may have started signed out. Never inspect CLI state while a guest.
    setInterval(() => {
      if (demoMode()) return;
      const m = statMtime(codexAuthFile());
      if (m === this.codexAcct) return;
      this.codexAcct = m;
      this.cancelCodex?.();
      delete this.q.codex;
      this.changed("codex");
      onSwitch();
      this.refreshCodex();
    }, 20_000).unref?.();
  }

  /** 「独立登录」 was switched: the numbers on screen belong to the other account. */
  loginChanged(id: "claude" | "codex") {
    if (id === "codex") {
      this.cancelCodex?.();
      this.codexAcct = statMtime(codexAuthFile());
    } else {
      this.tried.claude = undefined;
      this.reading.claude = undefined; // what is being read is dropped when it arrives
    }
    delete this.q[id];
    this.changed(id);
    void (id === "codex" ? this.refreshCodex() : this.refreshClaude());
  }

  /** Read Codex's limits again when the last reading is older than `maxAgeMs` (in the background). */
  refreshCodexIfStale(maxAgeMs: number) {
    if (Date.now() - (this.q.codex?.at ?? 0) > maxAgeMs || expired(this.q.codex)) this.refreshCodex().catch(() => {});
  }
  /** A number that can be read again is missing on screen, because its window was reset. */
  get expired() {
    return expired(this.q.claude) || expired(this.q.codex) || expired(this.q.gemini);
  }

  /** Progress stays in memory. A stale callback cannot clear another profile’s pending state. */
  private checking(id: string) {
    const generation = this.profileGeneration;
    const count = this.pending.get(id) ?? 0;
    this.pending.set(id, count + 1);
    if (!count) this.progress();
    return () => {
      if (generation !== this.profileGeneration) return;
      const remaining = (this.pending.get(id) ?? 1) - 1;
      if (remaining) this.pending.set(id, remaining);
      else {
        this.pending.delete(id);
        this.progress();
      }
    };
  }
  private progress() {
    if (this.pending.size) this.q.refreshing = [...this.pending.keys()];
    else delete this.q.refreshing;
    this.emit("changed", this.q, "refreshing");
  }

  private changed(source: keyof Quota, id?: string) {
    try {
      if (source !== "apiBalances" && !demoMode()) {
        const { apiBalances, refreshing, ...builtins } = this.q;
        writeFileSync(file(), JSON.stringify(builtins, null, 2));
      }
    } catch {
      /* ignore */
    }
    this.emit("changed", this.q, source, id);
  }

  /** At startup: take the newest `rate_limit_event` from saved Claude transcripts (if newer than the cache). */
  async seedClaudeFromLogs(files: string[]) {
    if (demoMode()) return;
    const generation = this.profileGeneration;
    const newest = files.map((file) => ({ file, at: statMtime(file) })).sort((a, b) => b.at - a.at);
    for (const { file, at } of newest) {
      if (at <= (this.q.claude?.at ?? 0)) break;
      let info;
      try {
        const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
        for await (const line of lines) {
          if (!line.includes("rate_limit_event")) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.type === "rate_limit_event" && ev.rate_limit_info?.unifiedWindows) info = ev.rate_limit_info;
          } catch {
            /* a partial last line must not obscure the last complete reading */
          }
        }
      } catch {
        continue;
      }
      // A live event might have come in while reading the transcript.
      if (generation !== this.profileGeneration) return;
      if (info && at > (this.q.claude?.at ?? 0)) this.fromClaudeEvent(info, at);
    }
  }

  /** From a stream-json `rate_limit_event`. */
  fromClaudeEvent(info: any, at = Date.now()) {
    if (demoMode() || !Number.isFinite(at) || at < (this.q.claude?.at ?? 0)) return;
    const w = info?.unifiedWindows ?? {};
    const win = (x: any): QuotaWindow | undefined =>
      x && Number.isFinite(x.utilization) && Number.isFinite(x.resetsAt ?? 0)
        ? { usedPercent: Math.round(x.utilization * 1000) / 10, resetsAt: (x.resetsAt ?? 0) * 1000, status: x.status }
        : undefined;
    const short = win(w.five_hour), weekly = win(w.seven_day);
    if (!short && !weekly) return;
    this.q.claude = { short, weekly, shortLabel: "5 小时", at };
    this.changed("claude");
  }

  /** Ask Codex's app-server for the account's rate limits. */
  refreshCodex(): Promise<void> {
    if (demoMode()) return Promise.resolve();
    if (this.codexPending) return this.codexPending;
    let exe: string;
    try {
      exe = locateCodex();
    } catch {
      return Promise.resolve();
    }
    const acct = statMtime(codexAuthFile());
    const finish = this.checking("codex");
    return this.codexPending = new Promise<void>((resolve) => {
      const p = spawn(exe, ["app-server"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
      let buf = "";
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        this.cancelCodex = undefined;
        this.codexPending = undefined;
        finish();
        try {
          p.kill();
        } catch {
          /* ignore */
        }
        resolve();
      };
      this.cancelCodex = done;
      const timer = setTimeout(done, 10_000);
      const send = (o: object) => p.stdin.write(JSON.stringify(o) + "\n");
      p.on("error", done);
      p.on("close", done);
      p.stdin.on("error", done);
      p.stdout.on("error", done);
      p.stdout.setEncoding("utf8");
      p.stdout.on("data", (d: string) => {
        if (finished) return;
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          let m: any;
          try {
            m = JSON.parse(line);
          } catch {
            continue;
          }
          if (m?.id === 1) {
            if (m.error) return done();
            send({ method: "initialized" });
            send({ id: 2, method: "account/rateLimits/read", params: {} });
          } else if (m?.id === 2) {
            if (acct !== statMtime(codexAuthFile())) return done();
            const rl = m.result?.rateLimits;
            if (rl) {
              const win = (x: any): QuotaWindow | undefined =>
                x ? { usedPercent: x.usedPercent, resetsAt: (x.resetsAt ?? 0) * 1000, windowMins: x.windowDurationMins } : undefined;
              const short = win(rl.primary);
              this.q.codex = {
                short,
                weekly: win(rl.secondary),
                shortLabel: short?.windowMins ? (short.windowMins % 60 === 0 ? `${short.windowMins / 60} 小时` : `${short.windowMins} 分钟`) : "短周期",
                plan: rl.planType ?? undefined,
                at: Date.now(),
                acct,
              };
              this.changed("codex");
            } else if (m.error && this.q.codex?.acct !== acct) {
              // not signed in / no limits for this account: show nothing rather than an old account's numbers
              delete this.q.codex;
              this.changed("codex");
            }
            return done();
          }
        }
      });
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "claude-studio", title: APP_NAME, version: "0.2.0" } } });
    });
  }

  /** Read again when the last try, or what a conversation reported, is older than `maxAgeMs` (in the background). */
  refreshIfStale(id: "claude" | "gemini", maxAgeMs: number) {
    const age = Date.now() - Math.max(this.tried[id] ?? 0, this.q[id]?.at ?? 0);
    if (age > maxAgeMs || (age > 60_000 && expired(this.q[id]))) void (id === "claude" ? this.refreshClaude() : this.refreshGemini());
  }
  /** Ask Claude Code for the signed-in account's limits. Its conversations report them too, but only while they run. */
  refreshClaude = () => this.read("claude", locateClaude, claudeUsage);
  /** Ask Antigravity CLI for the signed-in Google account's limits (`agy usage --json`; no files are read). */
  refreshGemini = () => this.read("gemini", locateAgy, agyUsage);

  private read(id: "claude" | "gemini", locate: () => string | null | undefined, ask: (exe: string) => Promise<{ usage?: SubQuota; failed?: SubQuota["failed"] }>): Promise<void> {
    const exe = demoMode() ? null : locate();
    if (!exe) return Promise.resolve();
    const going = this.reading[id];
    if (going) return going;
    const generation = this.profileGeneration;
    const finish = this.checking(id);
    this.tried[id] = Date.now();
    const mine: Promise<void> = ask(exe).then(({ usage, failed }) => {
      if (this.reading[id] !== mine) return;
      if (generation !== this.profileGeneration || demoMode()) return;
      // Offline, just woken up, busy: that says nothing about the limits. The last numbers hold until their window is reset.
      this.q[id] = usage ?? { ...(this.q[id] ?? { shortLabel: "5 小时", at: 0 }), failed };
      this.changed(id);
    }).finally(() => {
      if (this.reading[id] === mine) this.reading[id] = undefined;
      finish();
    });
    return this.reading[id] = mine;
  }

  forgetDeepseek() {
    this.balanceRequest?.controller.abort();
    this.balanceRequest = undefined;
    if (!this.q.deepseek) return;
    delete this.q.deepseek;
    this.changed("deepseek");
  }

  async refreshDeepseek(): Promise<void> {
    if (demoMode()) return;
    const key = deepseekKey();
    if (!key) return this.forgetDeepseek();
    if (this.balanceRequest?.key === key) return this.balanceRequest.done;
    if (this.balanceRequest) this.forgetDeepseek();
    const controller = new AbortController();
    const finish = this.checking("deepseek");
    const done = fetchFunds("deepseek", key, controller.signal).then(balance => {
      if (controller.signal.aborted || demoMode()) return;
      this.q.deepseek = balance;
      this.changed("deepseek");
    }).finally(() => {
      if (this.balanceRequest?.controller === controller) this.balanceRequest = undefined;
      finish();
    });
    this.balanceRequest = { controller, key, done };
    return done;
  }

  /** A task finishing during an earlier read needs one trailing check. Several
   * completions coalesce, and the cash endpoint never stalls pack updates. */
  afterApiUse(id: string) {
    return this.refreshApiBalances([id], "finished");
  }

  /** The provider would not run this GLM model. Its list of packs can still show tokens for a while. */
  packRefused(id: string, model: string) {
    const balance = this.q.apiBalances?.[id];
    if (balance) {
      this.q.apiBalances![id] = { ...balance, spent: glmSpent(balance, model) };
      this.changed("apiBalances", id);
    }
    void this.refreshApiBalances([id]);
  }

  /** Only background reads are age-limited. An explicit refresh joins matching
   * work already in flight. A change of connection always starts from scratch. */
  async refreshApiBalances(scope?: "changed" | "stale" | string[], reason?: "finished" | "settlement"): Promise<void> {
    if (!this.agents) return;
    if (demoMode()) {
      if (this.accounts.size || this.q.apiBalances) this.resetForProfile();
      return;
    }
    const agents = this.agents;
    const enabled = agents.all().filter(a => a.enabled && a.type === "openai" && a.openai?.hasKey);
    let cleared = false;
    for (const [id, account] of this.accounts) {
      if (enabled.some(a => a.id === id && a.openai === account.config)) continue;
      cancelCheck(account);
      this.accounts.delete(id);
      if (this.q.apiBalances?.[id]) {
        delete this.q.apiBalances[id];
        cleared = true;
      }
    }
    if (cleared) this.changed("apiBalances");
    await Promise.all(enabled.map(async ({ id, openai }) => {
      const provider = balanceProvider(openai?.baseUrl);
      if (!provider || !openai || (Array.isArray(scope) && !scope.includes(id))) return;
      const previous = this.accounts.get(id);
      if (reason && previous) previous.consumption = (previous.consumption ?? 0) + 1;
      if (scope === "changed" && previous) return;
      const q = this.q.apiBalances?.[id];
      const due = (at?: number) => scope !== "stale" || !at || Date.now() - at >= API_REFRESH_MS;
      const account: AccountCheck = previous ?? { config: openai, request: new AbortController() };
      const money = !account.funds && due(q?.at);
      const packs = provider === "zhipu" && !account.packs && due(q?.packAt);
      const catalog = glmPackPriority(openai) && !account.catalog && (account.catalogDue ?? 0) <= Date.now();
      if (money || packs || catalog) {
        this.accounts.set(id, account);
        const { signal } = account.request;
        const key = agents.keyForEndpoint(id, openai.baseUrl);
        if (!key) {
          cancelCheck(account);
          // Retain ownership of this error so removing or replacing the connection clears it.
          this.accounts.set(id, { config: openai, request: new AbortController() });
          (this.q.apiBalances ??= {})[id] = { balances: [], at: Date.now(), error: "无法读取保存的 Key" };
          this.changed("apiBalances", id);
          return;
        }
        const publish = (part: Partial<ApiBalance>) => {
          if (signal.aborted || demoMode() || this.accounts.get(id) !== account) return;
          const balances = this.q.apiBalances ??= {};
          balances[id] = { ...(balances[id] ?? { balances: [], at: 0 }), ...part };
          this.changed("apiBalances", id);
        };
        const start = (kind: "funds" | "packs" | "catalog", read: () => Promise<Partial<ApiBalance>>) => {
          if (kind !== "funds" && !account.packs && !account.catalog) account.prepareUntil = undefined;
          const finish = this.checking(id);
          const run = async () => {
            while (!signal.aborted) {
              const before = account.consumption;
              const part = await read();
              if (kind !== "catalog" && before !== account.consumption) continue;
              publish(part);
              break;
            }
          };
          account[kind] = run().finally(() => {
            account[kind] = undefined;
            finish();
          });
        };
        if (money) start("funds", async () => ({
          available: undefined, error: undefined, ...await fetchFunds(provider, key, signal),
        }));
        if (packs) start("packs", async () => ({
          packs: undefined, packError: undefined, ...await fetchPacks(key, signal), packAt: Date.now(),
        }));
        if (catalog) start("catalog", async () => {
          const stop = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
          const packCatalog = glmCatalog(await fetchApiModels(openai.baseUrl, key, stop));
          account.catalogDue = Date.now() + (packCatalog ? 60 : 5) * 60_000;
          return packCatalog ? { packCatalog } : {};
        });
      }
      if (provider === "zhipu" && reason === "finished") {
        // One trailing read per active configuration. Never make a task wait
        // for settlement or let an old timer refresh a new key with the same id.
        clearTimeout(account.settlement);
        account.settlement = setTimeout(() => {
          account.settlement = undefined;
          if (account.request.signal.aborted || this.accounts.get(id) !== account || demoMode()) return;
          if (!agents.all().some(a => a.id === id && a.enabled && a.openai === account.config && a.openai?.hasKey)) return;
          void this.refreshApiBalances([id], "settlement");
        }, GLM_SETTLEMENT_MS);
        account.settlement.unref?.();
      }
      await Promise.all([account.funds, account.packs, account.catalog]);
    }));
  }

  /** Give a cold (or recently used) GLM task a bounded opportunity to use its
   * own grant. Never wait for the cash API, other agents or a CLI here. */
  async prepareApi(id: string) {
    if (demoMode()) return;
    const a = this.agents?.all().find(a => a.id === id && a.enabled);
    if (!a?.openai?.hasKey || !glmPackPriority(a.openai)) return;
    const last = this.q.apiBalances?.[id]?.packAt ?? 0;
    if ((!last || Date.now() - last >= API_REFRESH_MS) && !this.accounts.get(id)?.packs) {
      void this.refreshApiBalances([id]);
    }
    const account = this.accounts.get(id);
    if (!account?.packs && !account?.catalog) return;
    // A candidate can be checked twice, while ranking and just before execution.
    // Both share one time budget for the same pending read.
    const remaining = (account.prepareUntil ??= Date.now() + 1_500) - Date.now();
    if (remaining <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([account.packs, account.catalog]),
        new Promise<void>(resolve => { timer = setTimeout(resolve, remaining); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
