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
}

interface Limit {
  until: number;
  reason: string;
}
/** members that just reported a usage limit / no balance (until their reset) */
const limited = new Map<string, Limit>();

const approxRecovery = (t: number) => `约 ${new Date(t + 30 * 60_000).getHours()} 点恢复`;

/** "try again at 11:37 PM", "resets at 14:30", "retry after 3600" → epoch ms; else in an hour. */
function resetFrom(text: string): number {
  const now = Date.now();
  const m = text.match(/(?:at|until|于)\s*(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
  if (m) {
    let h = Number(m[1]);
    const ap = m[3]?.toUpperCase();
    if (ap === "PM" && h < 12) h += 12;
    if (ap === "AM" && h === 12) h = 0;
    const d = new Date();
    d.setHours(h, Number(m[2]), 0, 0);
    if (d.getTime() < now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  const s = text.match(/retry[- ]after[:\s]*(\d+)/i);
  if (s) return now + Number(s[1]) * 1000;
  return now + 60 * 60 * 1000;
}

const LIMIT_RE = /usage limit|limit reached|hit your (usage )?limit|rate.?limit|quota|insufficient (balance|quota)|余额不足|额度/i;

/** A delegation came back: a usage-limit / balance error marks the member out until its reset. */
export function noteDelegationError(who: string, text: string) {
  if (!text || !LIMIT_RE.test(text)) return;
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
  for (const sub of [quota?.codex, (quota as any)?.gemini]) {
    const fresh = sub && Date.now() - ((sub as any).at ?? 0) < CODEX_FRESH_MS ? sub : undefined;
    for (const w of [fresh?.short, fresh?.weekly]) if (w && w.usedPercent >= 100 && w.resetsAt > Date.now()) t.push(w.resetsAt);
  }
  return t.length ? Math.min(...t) : undefined;
}

/** Another account signed in / a fresh reading shows room: forget the limit noted for this member. */
export const clearLimit = (who: string) => limited.delete(who);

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
  if (id === "codex") {
    const a = src.auth().codex;
    if (a && a.state !== "ok") return { ok: false, note: "未登录" };
    return subState(src.quota().codex);
  }
  if (id === "deepseek") {
    if (!src.hasKey("deepseek")) return { ok: false, note: "缺 API Key" };
    const d = src.quota().deepseek;
    if (d && d.available === false) return { ok: false, note: "余额不足" };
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
export function unavailable(ids: string[], src: StatusSources): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of ids) {
    const s = memberState(id, src);
    if (!s.ok) out[id] = s.note;
  }
  return out;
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
