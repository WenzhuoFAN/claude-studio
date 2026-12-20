// Subscription quota and API balances. Sources:
//  - Claude:   `rate_limit_event` lines in `claude -p --output-format stream-json` (five_hour / seven_day utilization)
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
import type { AgentDef, Quota, QuotaWindow } from "../shared/types";
import { deepseekKey, locateAgy, locateCodex } from "../../../../packages/bridge/src/locate";
import { refreshAgyUsage } from "./antigravity";
import { profileFile, profileIsGuest } from "./profileStorage";
import { balanceProvider } from "../shared/providers";
import type { AgentStore } from "./agents";
import { fetchBalance } from "./balances";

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

export class QuotaTracker extends EventEmitter {
  q: Quota = {};
  private cancelCodex?: () => void;
  private geminiWanted = false;
  private balanceRequest?: AbortController;

  private readonly agents?: Pick<AgentStore, "all" | "keyForEndpoint">;
  private readonly accounts = new Map<string, { config: AgentDef["openai"]; request: AbortController }>();

  constructor(agents?: Pick<AgentStore, "all" | "keyForEndpoint">) {
    super();
    this.agents = agents;
    if (demoMode()) return;
    try {
      if (existsSync(file())) {
        const cached: Quota | null = JSON.parse(readFileSync(file(), "utf8"));
        for (const id of ["claude", "codex", "gemini"] as const) {
          const q = cached?.[id];
          if (q && Number.isFinite(q.at) && [q.short, q.weekly].every((w) => !w || (Number.isFinite(w.usedPercent) && Number.isFinite(w.resetsAt)))) this.q[id] = q;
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
    this.geminiWanted = false;
    this.balanceRequest?.abort();
    this.balanceRequest = undefined;
    for (const account of this.accounts.values()) account.request.abort();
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

  /** Read Codex's limits again when the last reading is older than `maxAgeMs` (in the background). */
  refreshCodexIfStale(maxAgeMs: number) {
    if (Date.now() - (this.q.codex?.at ?? 0) > maxAgeMs) this.refreshCodex().catch(() => {});
  }

  private changed(source: keyof Quota) {
    try {
      if (source !== "apiBalances" && !demoMode()) {
        const { apiBalances, ...builtins } = this.q;
        writeFileSync(file(), JSON.stringify(builtins, null, 2));
      }
    } catch {
      /* ignore */
    }
    this.emit("changed", this.q, source);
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
    if (demoMode()) return;
    const w = info?.unifiedWindows ?? {};
    const win = (x: any): QuotaWindow | undefined =>
      x && typeof x.utilization === "number" ? { usedPercent: Math.round(x.utilization * 1000) / 10, resetsAt: (x.resetsAt ?? 0) * 1000, status: x.status } : undefined;
    this.q.claude = { short: win(w.five_hour), weekly: win(w.seven_day), shortLabel: "5 小时", at };
    this.changed("claude");
  }

  /** Ask Codex's app-server for the account's rate limits. */
  refreshCodex(): Promise<void> {
    if (demoMode() || this.cancelCodex) return Promise.resolve();
    let exe: string;
    try {
      exe = locateCodex();
    } catch {
      return Promise.resolve();
    }
    const acct = statMtime(codexAuthFile());
    return new Promise<void>((resolve) => {
      const p = spawn(exe, ["app-server"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
      let buf = "";
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        this.cancelCodex = undefined;
        try {
          p.kill();
        } catch {
          /* ignore */
        }
        resolve();
      };
      this.cancelCodex = done;
      const timer = setTimeout(done, 20000);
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
            } else if (m.error) {
              // not signed in / no limits for this account: show nothing rather than an old account's numbers
              delete this.q.codex;
              this.changed("codex");
            }
            return done();
          }
        }
      });
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "claude-studio", title: "Claude 的工作室", version: "0.2.0" } } });
    });
  }

  /** Drop Gemini's numbers (background reading is off: old numbers would only go stale on screen). */
  forgetGemini() {
    this.geminiWanted = false;
    if (!this.q.gemini) return;
    delete this.q.gemini;
    this.changed("gemini");
  }
  /** Read Gemini's limits again when the last reading is older than `maxAgeMs` (in the background). */
  refreshGeminiIfStale(maxAgeMs: number) {
    if (Date.now() - (this.q.gemini?.at ?? 0) > maxAgeMs) this.refreshGemini().catch(() => {});
  }
  /** Ask Antigravity CLI for the signed-in Google account's quota (`agy usage --json`; no files are read). */
  refreshGemini(): Promise<void> {
    if (demoMode()) return Promise.resolve();
    const exe = locateAgy();
    if (!exe) return Promise.resolve();
    // Concurrent usage checks share a single callback, including a re-enable.
    const generation = this.profileGeneration;
    this.geminiWanted = true;
    return refreshAgyUsage(exe, (q) => {
      if (!this.geminiWanted || generation !== this.profileGeneration || demoMode()) return;
      if (q) this.q.gemini = q;
      else delete this.q.gemini;
      this.changed("gemini");
    });
  }

  forgetDeepseek() {
    this.balanceRequest?.abort();
    this.balanceRequest = undefined;
    if (!this.q.deepseek) return;
    delete this.q.deepseek;
    this.changed("deepseek");
  }

  async refreshDeepseek(): Promise<void> {
    if (demoMode()) return;
    const key = deepseekKey();
    if (!key) return this.forgetDeepseek();
    this.balanceRequest?.abort();
    const request = this.balanceRequest = new AbortController();
    const balance = await fetchBalance("deepseek", key, request.signal);
    if (request.signal.aborted) return;
    this.q.deepseek = balance;
    this.balanceRequest = undefined;
    this.changed("deepseek");
  }

  /** AgentStore replaces the connection object on save, even when only the Key changed.
   * Drop the previous account before waiting for a new value. Custom balances stay in memory. */
  async refreshApiBalances(scope?: "changed" | string[]): Promise<void> {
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
      account.request.abort();
      this.accounts.delete(id);
      if (this.q.apiBalances?.[id]) {
        delete this.q.apiBalances[id];
        cleared = true;
      }
    }
    if (cleared) this.changed("apiBalances");
    await Promise.all(enabled.map(async ({ id, openai }) => {
      const provider = balanceProvider(openai?.baseUrl);
      if (!provider || (Array.isArray(scope) && !scope.includes(id))) return;
      const previous = this.accounts.get(id);
      if (scope === "changed" && previous) return;
      previous?.request.abort();
      const request = new AbortController();
      this.accounts.set(id, { config: openai, request });
      const key = agents.keyForEndpoint(id, openai?.baseUrl);
      const balance = key
        ? await fetchBalance(provider, key, request.signal)
        : { balances: [], at: Date.now(), error: "无法读取保存的 Key" };
      if (request.signal.aborted || demoMode() || this.accounts.get(id)?.request !== request) return;
      (this.q.apiBalances ??= {})[id] = balance;
      this.changed("apiBalances");
    }));
  }
}
