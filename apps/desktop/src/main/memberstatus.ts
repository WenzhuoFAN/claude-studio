// Live availability of the team members, for the lead: who is logged in, who has a key / balance, whose
// quota is running out. Built from what the app already knows (login checks, quota reads, stored keys) — no
// CLI is started for it — plus what delegations report (a usage limit marks a member out until its reset).
// The lead gets it in the roster every message; the bridge asks it before each delegation (/status) and
// refuses one to an unavailable member at once, so no tokens or time go into a call that cannot work.
import type { AuthInfo, Quota, SubQuota } from "../shared/types";
import { CODEX_FRESH_MS } from "./quota";

export interface MemberState {
  /** false = do not delegate to it now */
  ok: boolean;
  /** short note for the lead ("额度紧张" or "额度用尽") */
  note: string;
  /** Only a specifically assigned Codex delegation may wait for an active sign-in. */
  waitingForLogin?: boolean;
}

interface Limit {
  until: number;
  reason: string;
}
/** members that just reported a usage limit / no balance (until their reset) */
const limited = new Map<string, Limit>();

const approxRecovery = (t: number) => `约 ${new Date(t + 30 * 60_000).getHours()} 点恢复`;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "try again at 11:37 PM", "resets 5:40am", "resets Dec 14 at 5am", "in 2 hours 10 minutes", "retry after 3600" → epoch ms; else in an hour. */
export function resetFrom(text: string, now = Date.now()): number {
  const clock = (h: number, ap?: string) => (ap?.toLowerCase() === "pm" && h < 12 ? h + 12 : ap?.toLowerCase() === "am" && h === 12 ? 0 : h);
  const dm = text.match(/(?:at|until|on|resets?)\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+\d{4})?(?:,|\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (dm) {
    const d = new Date(now);
    d.setMonth(MONTHS.indexOf(dm[1].toLowerCase()), Number(dm[2]));
    d.setHours(clock(Number(dm[3]), dm[5]), Number(dm[4] ?? 0), 0, 0);
    if (d.getTime() < now - 86400_000) d.setFullYear(d.getFullYear() + 1);
    return d.getTime();
  }
  const m = text.match(/(?:at|until|于|resets?)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (m && (m[2] || m[3])) {
    const d = new Date(now);
    d.setHours(clock(Number(m[1]), m[3]), Number(m[2] ?? 0), 0, 0);
    if (d.getTime() < now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  const r = text.match(/\bin\s+((?:\d+\s*(?:d|h|m|s)[a-z]*[\s,]*(?:and\s+)?)+)/i);
  if (r) {
    let ms = 0;
    for (const x of r[1].matchAll(/(\d+)\s*(d|h|m|s)/gi)) ms += Number(x[1]) * { d: 86400_000, h: 3600_000, m: 60_000, s: 1000 }[x[2].toLowerCase() as "d" | "h" | "m" | "s"];
    if (ms) return now + ms;
  }
  const s = text.match(/retry[- ]after[:\s]*(\d+)/i);
  if (s) return now + Number(s[1]) * 1000;
  return now + 60 * 60 * 1000;
}

// "You've hit your 5-hour limit · resets 5:40am", "You've reached your weekly limit", "usage limit reached", "quota exceeded", 余额不足 …
// A bare "quota" (e.g. a path or a diagnostic) must not reassign the user's task.
const LIMIT_RE = /(?:hit|reached|exceeded) your [^.\n]{0,40}\blimit|(?:usage|rate)[ _-]?limit(?:s?[ _-](?:exceeded|reached|error|hit|exhausted)|ed\b)|\b(?:usage|rate) limit\b(?!\.)|quota[ _-](?:exceeded|exhausted|depleted|reached|limit)|(?:exceeded|exhausted) (?:your |the )?(?:current |available )?quota|resource[ _-]?exhausted|credit balance (?:is )?too low|out of (?:extra )?(?:usage|credits|quota)|insufficient[ _-](?:balance|quota|credits)|(?:余额|额度|配额)(?:已|已经)?(?:不足|耗尽|用尽|用完|超限|达到上限)|(?:超出|超过)(?:了)?(?:可用)?(?:额度|配额)/i;
/** The text of a failure says: out of quota / balance. */
export const isUsageLimit = (text: string) => LIMIT_RE.test(text);

/** A run or delegation came back: a usage-limit / balance error marks the agent out until its reset. */
export function noteDelegationError(who: string, text: string) {
  if (!text || !isUsageLimit(text)) return;
  const until = resetFrom(text);
  limited.set(who, { until, reason: /balance|余额/i.test(text) ? "余额不足" : `额度用尽，${approxRecovery(until)}` });
}
/** Earliest time one of these members is expected back from a usage limit (noted ones, Codex quota). */
export function earliestBack(ids: string[], quota?: { codex?: { short?: { usedPercent: number; resetsAt: number }; weekly?: { usedPercent: number; resetsAt: number } } }): number | undefined {
  const t: number[] = [];
  for (const id of ids) {
    const l = limited.get(id);
    if (l && l.until > Date.now()) t.push(l.until);
  }
  for (const [id, sub] of [["claude", (quota as any)?.claude], ["codex", quota?.codex], ["gemini", (quota as any)?.gemini]] as const) {
    if (!ids.includes(id)) continue;
    const fresh = sub && Date.now() - ((sub as any).at ?? 0) < CODEX_FRESH_MS ? sub : undefined;
    for (const w of [fresh?.short, fresh?.weekly]) if (w && w.usedPercent >= 100 && w.resetsAt > Date.now()) t.push(w.resetsAt);
  }
  return t.length ? Math.min(...t) : undefined;
}

/** Another account signed in / a fresh reading shows room: forget the limit noted for this member. */
export const clearLimit = (who: string) => limited.delete(who);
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
}

/** Subscription windows → used up / tight. Only a fresh reading counts (an old one may belong to another account or a window that has reset). */
function subState(raw: SubQuota | undefined): MemberState {
  const now = Date.now();
  const q = raw && now - raw.at < CODEX_FRESH_MS ? raw : undefined;
  for (const [w, label] of [
    [q?.short, q?.shortLabel ?? "短期"],
    [q?.weekly, "每周"],
  ] as const) {
    if (!w || typeof w !== "object") continue;
    if (w.usedPercent >= 100 && w.resetsAt > now) return { ok: false, note: `${label}额度用尽，${approxRecovery(w.resetsAt)}` };
  }
  const hot = [q?.short, q?.weekly].some((w) => w && w.usedPercent >= 85 && w.resetsAt > now);
  if (hot) return { ok: true, note: "额度紧张（剩不到15%），只派必要的活" };
  return { ok: true, note: "" };
}

/** Status of one member (ids as in the agent registry). */
export function memberState(id: string, src: StatusSources): MemberState {
  const lim = limited.get(id);
  if (lim && lim.until > Date.now()) return { ok: false, note: lim.reason };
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
  return { ok: true, note: "" };
}

/** Members that cannot take work now, with the reason (for the bridge's /status). */
export function delegationStatus(ids: string[], src: StatusSources) {
  const unavailable: Record<string, string> = {};
  const waitingForLogin: Record<string, boolean> = {};
  for (const id of ids) {
    const s = memberState(id, src);
    if (!s.ok) unavailable[id] = s.note;
    if (s.waitingForLogin) waitingForLogin[id] = true;
  }
  return { unavailable, waitingForLogin };
}

/**
 * How much of its weekly subscription quota a member has left, in coarse steps (so the lead's prompt stays the same
 * between small changes): 多 (≥ 60 %), 中 (30–60 %), 少 (< 30 %); "" = not known. DeepSeek pays per use.
 * The lead uses it to spread work so that no one agent's weekly quota runs out early.
 */
export function quotaLeft(id: string, src: StatusSources): string {
  if (id === "deepseek") return "按量付费";
  const q = src.quota();
  const sub = id === "claude" ? q.claude : id === "codex" ? q.codex : src.isAgy(id) ? q.gemini : undefined;
  const w = sub?.weekly;
  // a weekly figure moves slowly: a reading from the last 6 hours still counts (unless that week has reset)
  if (!sub || !w || Date.now() - sub.at > 6 * 3600_000 || (w.resetsAt && w.resetsAt < Date.now())) return "";
  const left = 100 - w.usedPercent;
  return left >= 60 ? "多" : left >= 30 ? "中" : "少";
}
