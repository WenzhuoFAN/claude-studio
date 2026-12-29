// Live availability of the team members, for the lead: who is logged in, who has a key / balance, whose
// quota is running out. Built from what the app already knows (login checks, quota reads, stored keys) — no
// CLI is started for it — plus what delegations report (a usage limit marks a member out until its reset).
// The lead gets it in the roster every message; the bridge asks it before each delegation (/status) and
// refuses one to an unavailable member at once, so no tokens or time go into a call that cannot work.
import type { ApiBalance, AuthInfo, Quota, SubQuota } from "../shared/types";
import { CODEX_FRESH_MS } from "./quota";

export interface MemberState {
  /** false = do not delegate to it now */
  ok: boolean;
  /** short note for the lead ("额度紧张" or "额度用尽") */
  note: string;
  /** Only a specifically assigned Codex delegation may wait for an active sign-in. */
  waitingForLogin?: boolean;
  quotaRetryAt?: number;
  estimatedReset?: boolean;
}

interface Limit {
  at: number;
  until: number;
  reason: string;
  throttled: boolean;
  estimatedReset: boolean;
}
/** members that just reported a usage limit / no balance (until their reset) */
const limited = new Map<string, Limit>();

const approxRecovery = (t: number) => `约 ${new Date(t + 30 * 60_000).getHours()} 点恢复`;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "try again at 11:37 PM", "resets 5:40am", "resets Dec 14 at 5am", "in 2 hours 10 minutes", "retry after 3600" → epoch ms; else in an hour. */
export function resetFrom(text: string, now = Date.now(), fallbackMs = 3600_000): number {
  const retry = text.match(/\bretry[- ]after[:\s]*(\d+(?:\.\d+)?)(?:\s*(ms|milli(?:second)?s?))?\b/i);
  if (retry) {
    const delay = Math.ceil(Number(retry[1]) * (retry[2] ? 1 : 1000));
    if (Number.isSafeInteger(now + delay)) return now + delay;
  }
  const clock = (h: number, ap?: string) => (ap?.toLowerCase() === "pm" && h < 12 ? h + 12 : ap?.toLowerCase() === "am" && h === 12 ? 0 : h);
  const dm = text.match(
    /(?:at|until|on|resets?)\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+\d{4})?(?:,|\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i,
  );
  if (dm) {
    const d = new Date(now);
    d.setMonth(MONTHS.indexOf(dm[1].toLowerCase()), Number(dm[2]));
    d.setHours(clock(Number(dm[3]), dm[5]), Number(dm[4] ?? 0), 0, 0);
    if (d.getTime() < now - 86400_000) d.setFullYear(d.getFullYear() + 1);
    return d.getTime();
  }
  // Zhipu: 「您的限额将在 2026-12-25 18:00:00 重置」, in Beijing time
  const cn = text.match(/将?在\s*(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::\d{2})?\s*重置/);
  if (cn) {
    const at = Date.parse(cn[1] + "T" + cn[2] + ":00+08:00");
    if (at > now) return at;
  }
  const m = text.match(/(?:at|until|于|resets?)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (m && (m[2] || m[3])) {
    const d = new Date(now);
    d.setHours(clock(Number(m[1]), m[3]), Number(m[2] ?? 0), 0, 0);
    if (d.getTime() < now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  const duration = /\bin\s+(?=\d)/i.exec(text);
  if (duration) {
    const part = /(\d+(?:\.\d+)?)\s*(milliseconds?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])[\s,]*(?:and\s+)?/iy;
    part.lastIndex = duration.index + duration[0].length;
    let ms = 0,
      x: RegExpExecArray | null;
    while ((x = part.exec(text))) {
      const unit = x[2].toLowerCase();
      ms += Number(x[1]) * (unit === "ms" || unit.startsWith("milli") ? 1 : unit[0] === "d" ? 86400000 : unit[0] === "h" ? 3600000 : unit[0] === "m" ? 60000 : 1000);
    }
    if (ms && Number.isSafeInteger(now + Math.ceil(ms))) return now + Math.ceil(ms);
  }
  return now + fallbackMs;
}

// "You've hit your 5-hour limit · resets 5:40am", "You've reached your weekly limit", "usage limit reached", "quota exceeded", 余额不足 …
// A bare "quota" (e.g. a path or a diagnostic) must not reassign the user's task.
const LIMIT_RE = /(?:hit|reached|exceeded) your [^.\n]{0,40}\blimit|(?:usage|rate)[ _-]?limit(?:s?[ _-](?:exceeded|reached|error|hit|exhausted)|ed\b)|\b(?:usage|rate) limit\b(?!\.)|quota[ _-](?:exceeded|exhausted|depleted|reached|limit)|(?:exceeded|exhausted) (?:your |the )?(?:current |available )?quota|resource[ _-]?exhausted|credit balance (?:is )?too low|out of (?:extra )?(?:usage|credits|quota)|insufficient[ _-](?:balance|quota|credits)|(?:余额|额度|配额)(?:已|已经)?(?:不足|耗尽|用尽|用完|超限|达到上限)|(?:超出|超过)(?:了)?(?:可用)?(?:额度|配额)/i;
/** The text of a failure says: out of quota / balance. */
export const isUsageLimit = (text: string) => LIMIT_RE.test(text);
export const isRateLimit = (text: string) =>
  /rate[ _-]?limit(?:ed|[ _-](?:error|exceeded|reached|hit))\b|\brate limit\b(?!\.)|HTTP 429\b|请求过于频繁|接口中途报错.*(?:速率限制|访问量过大)/i.test(text) &&
  !/quota|credit|balance|用尽|余额|额度|配额|usage[ _-]?limit/i.test(text);

/** A run or delegation came back: a usage-limit / balance error marks the agent out until its reset. */
export function noteDelegationError(who: string, text: string) {
  // The plan lacks this model: another model works at once, waiting does not help.
  if (/套餐已到期或不含/.test(text)) return;
  const throttled = isRateLimit(text);
  if (!text || !(isUsageLimit(text) || throttled)) return;
  const at = Date.now();
  const reset = resetFrom(text, at, NaN);
  const estimatedReset = !Number.isFinite(reset);
  const until = estimatedReset ? at + (throttled ? 60_000 : 3600_000) : reset;
  const reason = throttled
    ? (/overload|访问量过大/i.test(text) ? "服务商繁忙，请稍后重试" : "请求过于频繁，请稍后重试")
    // Zhipu names the empty purse beside a used-up window. The window is what blocks.
    : /balance|余额/i.test(text) && !/额度用尽/.test(text) ? "余额不足" : `额度用尽，${approxRecovery(until)}`;
  limited.set(who, { at, until, reason, throttled, estimatedReset });
}

/** A member needs every blocking window to reopen. Different members are alternatives. */
export function earliestBack(ids: string[], quota?: Quota): number | undefined {
  const now = Date.now();
  let earliest = Infinity;
  for (const id of ids) {
    const sub = id === "codex" || id === "claude" || id === "gemini" ? quota?.[id] : undefined;
    let back = limited.get(id)?.until ?? 0;
    if (sub && now - sub.at < CODEX_FRESH_MS) {
      for (const w of [sub.short, sub.weekly]) if (w && w.usedPercent >= 100 && w.resetsAt > now) back = Math.max(back, w.resetsAt);
    }
    if (back > now) earliest = Math.min(earliest, back);
  }
  return Number.isFinite(earliest) ? earliest : undefined;
}

/** Another account signed in / a fresh reading shows room: forget the limit noted for this member. */
export const clearLimit = (who: string, freshBalanceOnly = false) => {
  if (!freshBalanceOnly || !limited.get(who)?.throttled) limited.delete(who);
};
export const clearAccountLimits = () => limited.clear();

/** A delegation succeeded: whatever limit was noted is over. */
export const noteDelegationOk = (who: string) => limited.delete(who);

export interface StatusSources {
  auth: () => AuthInfo;
  quota: () => Quota;
  installed: (id: string) => boolean;
  /** DeepSeek / Gemini (API) key present */
  hasKey: (id: string) => boolean;
  /** Gemini on Antigravity: signed in (undefined = not checked yet) */
  agyLogin: () => boolean | undefined;
  /** the member runs Antigravity CLI */
  isAgy: (id: string) => boolean;
  model?: (id: string) => string | undefined;
}

/** Subscription windows → used up / tight. Only a fresh reading counts (an old one may belong to another account or a window that has reset). */
function subState(raw: SubQuota | undefined): MemberState {
  const now = Date.now();
  const q = raw && now - raw.at < CODEX_FRESH_MS ? raw : undefined;
  const blocked = [q?.short, q?.weekly].filter(w => w && w.usedPercent >= 100 && w.resetsAt > now);
  if (blocked.length) {
    const until = Math.max(...blocked.map(w => w!.resetsAt));
    const label = q?.weekly?.resetsAt === until ? "每周" : q?.shortLabel ?? "短期";
    return { ok: false, note: `${label}额度用尽，${approxRecovery(until)}`, quotaRetryAt: until };
  }
  const hot = [q?.short, q?.weekly].some((w) => w && w.usedPercent >= 85 && w.resetsAt > now);
  if (hot) return { ok: true, note: "额度紧张（剩不到15%），只派必要的活" };
  return { ok: true, note: "" };
}

function usableTokens(balance: ApiBalance, model?: string) {
  const now = Date.now();
  if (balance.packError || now - (balance.packAt ?? balance.at) >= CODEX_FRESH_MS) return 0;
  return (balance.packs ?? []).reduce((sum, p) => p.unit === "tokens" && (p.expiresAt ?? Infinity) > now &&
    (p.scope === "通用" || p.scope === model?.trim().toLowerCase()) ? sum + p.remaining : sum, 0);
}

/** A missing balance, an expired reading and zero cash are not proof of unavailability. */
function freshBalance(id: string, q: Quota) {
  const balance = id === "deepseek" ? q.deepseek : q.apiBalances?.[id];
  if (!balance) return;
  if (Date.now() - balance.at < CODEX_FRESH_MS) return balance;
  if (balance.packAt && Date.now() - balance.packAt < CODEX_FRESH_MS)
    return { ...balance, available: undefined, balances: [] };
}

/** Only a fresh, usable balance belonging to this account can end a balance error.
 * Daily quotas, model request ceilings and Retry-After are independent of money. */
export function clearRecoveredBalance(id: string, src: StatusSources) {
  const failure = limited.get(id);
  if (failure?.reason !== "余额不足") return;
  const balance = freshBalance(id, src.quota());
  if (!balance) return;
  const funds = balance.at >= failure.at && !balance.error && balance.available !== false && balance.balances.some(b => Number(b.total) > 0);
  const tokens = (balance.packAt ?? balance.at) >= failure.at && usableTokens(balance, src.model?.(id)) > 0;
  if (funds || tokens) clearLimit(id, true);
}

/** Status of one member (ids as in the agent registry). */
export function memberState(id: string, src: StatusSources): MemberState {
  const lim = limited.get(id);
  // The legacy one-hour cooldown is not a reset time. Prefer a fresh,
  // exhausted subscription window if the provider subsequently reports it.
  if (lim?.estimatedReset && !lim.throttled && lim.reason !== "余额不足" &&
      (id === "claude" || id === "codex" || id === "gemini")) {
    const sub = subState(src.quota()[id]);
    if (sub.quotaRetryAt) {
      lim.until = sub.quotaRetryAt;
      lim.reason = sub.note;
      lim.estimatedReset = false;
    }
  }
  if (lim && lim.until > Date.now()) return { ok: false, note: lim.reason, estimatedReset: lim.estimatedReset, quotaRetryAt: lim.reason === "余额不足" ? undefined : lim.until };
  if (lim) limited.delete(id);
  if (!src.installed(id)) return { ok: false, note: "未安装" };
  if (id === "claude") {
    const a = src.auth().claude;
    if (a && (a.state === "signed_out" || a.state === "missing")) return { ok: false, note: "未登录" };
    return subState(src.quota().claude);
  }
  if (id === "codex") {
    const a = src.auth().codex;
    if (a?.state === "logging_in" || a?.state === "simulated") {
      const limits = subState(src.quota().codex);
      return limits.ok ? { ok: false, note: "正在登录", waitingForLogin: true } : limits;
    }
    if (a && a.state !== "ok") return { ok: false, note: "未登录" };
    return subState(src.quota().codex);
  }
  if (id === "deepseek") {
    if (!src.hasKey("deepseek")) return { ok: false, note: "缺 API Key" };
    const d = src.quota().deepseek;
    if (d && !d.error && Date.now() - d.at < CODEX_FRESH_MS && d.available === false) return { ok: false, note: "余额不足" };
    return { ok: true, note: "" };
  }
  if (src.isAgy(id)) {
    const l = src.agyLogin();
    if (l === false) return { ok: false, note: "未登录 Google 账号" };
    return subState(src.quota().gemini);
  }
  const balance = freshBalance(id, src.quota());
  if (balance && !balance.error && balance.available === false && !usableTokens(balance, src.model?.(id)))
    return { ok: false, note: "余额不足" };
  return { ok: true, note: "" };
}

/** Members that cannot take work now, with the reason (for the bridge's /status). */
export function delegationStatus(ids: string[], src: StatusSources) {
  const unavailable: Record<string, string> = {};
  const waitingForLogin: Record<string, boolean> = {};
  const quotaRetryAt: Record<string, number> = {};
  const quotas: Record<string, string> = {};
  for (const id of ids) {
    const s = memberState(id, src);
    quotas[id] = quotaLeft(id, src);
    if (!s.ok) unavailable[id] = s.note;
    if (s.waitingForLogin) waitingForLogin[id] = true;
    if (s.quotaRetryAt) quotaRetryAt[id] = s.quotaRetryAt;
  }
  return { unavailable, waitingForLogin, quotas, ...(Object.keys(quotaRetryAt).length ? { quotaRetryAt } : {}) };
}

/** Coarse, non-monetary hints only. A short window can be more restrictive than the week. */
export function quotaLeft(id: string, src: StatusSources, model?: string): string {
  const q = src.quota();
  const now = Date.now();
  const sub = id === "claude" ? q.claude : id === "codex" ? q.codex : src.isAgy?.(id) ? q.gemini : undefined;
  if (sub) {
    const windows = [now - sub.at < CODEX_FRESH_MS ? sub.short : undefined, now - sub.at <= 6 * 3600_000 ? sub.weekly : undefined];
    const active = windows.filter(w => w && (!w.resetsAt || w.resetsAt > now) && Number.isFinite(w.usedPercent));
    if (active.length) {
      const left = 100 - Math.max(...active.map(w => w!.usedPercent));
      return left >= 60 ? "多" : left >= 30 ? "中" : "少";
    }
  }
  const b = freshBalance(id, q);
  if (b) {
    const packs = usableTokens(b, model ?? src.model?.(id));
    if (packs > 0) return packs >= 100_000 ? "多" : packs >= 20_000 ? "中" : "少";
    if (!b.error && b.balances.length) return b.balances.some(x => Number(x.total) > 0) ? "按量付费" : "少";
  }
  return id === "deepseek" ? "按量付费" : "";
}
