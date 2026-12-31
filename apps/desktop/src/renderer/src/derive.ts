// Turn the flat event list into what the chat and the 分工面板 need.
import type { AgentDef, FileReview, RunEvent, RunMeta, WaitReason, Worker } from "../../shared/types";
import { DEFAULT_CLAUDE_PROFILE, effectiveClaudeProfile, type ClaudeProfile } from "../../shared/claudeProfile.ts";
import { FinishedTasks } from "../../shared/finishedTasks.ts";
import { summarizeReview } from "../../../../../packages/bridge/src/delivery.ts";

export interface Card {
  id: string;
  who: Worker;
  task: string;
  selection?: string;
  mode?: string;
  status: "running" | "done" | "failed" | "cancelled";
  /** moved to the background so Claude could read a steering message */
  detached?: boolean;
  queued?: boolean;
  dependsOn?: string[];
  requireVerified?: boolean;
  waitReason?: WaitReason;
  rework?: Extract<RunEvent, { k: "rework" }>["rework"];
  reviewId?: string;
  fileReviews?: FileReview[];
  preflight?: Extract<RunEvent, { k: "verification" }>;
  verification?: Extract<RunEvent, { k: "verification" }>;
  approved?: boolean;
  expired?: boolean;
  interrupted?: boolean;
  /** the lead gave its answer and ended the turn without this task */
  left?: boolean;
  /** false for a task that never got beyond the queue */
  began?: boolean;
  suspended?: boolean;
  startedAt: number;
  endedAt?: number;
  durationSec?: number;
  tokens?: number;
  cachedTokens?:number;
  outputTokens?:number;
  missingUsage?:number;
  files: string[];
  error?: string;
  answer?: string;
  verdict?: { pass: boolean; text: string };
  activity: Activity[];
  /** Cumulative progress while running. The final count replaces this snapshot. */
  liveTokens?: number;
  /** "Codex 单元 2", "DeepSeek 修复 #2" … */
  label: string;
  /** model the agent used */
  model?: string;
  /** true when the member continued its previous session in this conversation */
  resumed?: boolean;
  /** set when this delegation re-sends an earlier one for fixes */
  parentId?: string;
  attemptKind?: "rework" | "retry";
}

export function reviewSummary(c: Card) {
  return summarizeReview(c.fileReviews);
}

/** All task views and completion counts use the same precedence. */
export function taskState(c: Card): { tone: Card["status"] | "waiting" | "partial"; label: string } {
  const review = reviewSummary(c);
  if (review?.status === "partial") return { tone: "partial", label: "部分合并" };
  if (c.left) return { tone: "cancelled", label: "已取消" };
  if (c.interrupted) return { tone: "failed", label: "已中断" };
  if (c.suspended) return { tone: "waiting", label: "前置任务挂起" };
  if (c.rework?.state === "held") return { tone: "waiting", label: "挂起待处理" };
  if (c.expired) return { tone: "failed", label: "未合并" };
  if (review?.status === "pending") return { tone: "waiting", label: "待审查" };
  if (review?.status === "rejected" || c.approved === false) return { tone: "failed", label: "已拒绝" };
  if (c.reviewId) return { tone: "waiting", label: "待合并" };
  if (c.queued) return { tone: "waiting", label: "排队中" };
  if (c.waitReason?.kind === "stalled") return { tone: "waiting", label: "疑似停滞" };
  if (c.status === "running") return { tone: "running", label: c.detached ? "后台进行中" : "运行中" };
  if (c.status === "cancelled") return { tone: "cancelled", label: "已取消" };
  if (c.status === "failed") return { tone: "failed", label: "失败" };
  if (c.verification?.status === "stale") return { tone: "waiting", label: "需重新验证" };
  if (c.verification?.passed === false || (!c.verification && c.preflight?.passed === false)) return { tone: "failed", label: "验证失败" };
  if (c.verdict?.pass === false) return { tone: "failed", label: "需返工" };
  if (c.rework?.state === "assigned") return { tone: "waiting", label: "等待复验" };
  if (review?.status === "merged") return { tone: "done", label: "全部合并" };
  return { tone: "done", label: c.verdict ? "已通过" : "已完成" };
}

export type TaskCategory = ReturnType<typeof taskState>["tone"] | "review";

export interface DispatchTask {
  id: string;
  number: number;
  attempts: Card[];
  current: Card;
  /** Sum of execution times across assignments, excluding queued time. */
  seconds: number;
  starts: number[];
  state: ReturnType<typeof taskState>;
  category: TaskCategory;
}

type TaskIndex = Map<string, { task: DispatchTask; card: Card }>;

// The scheduler waits on a specific delegation, not on its latest replacement.
// A dependency without a record counts as unfinished.
export function blockedBy(c: Card, byId: TaskIndex): string[] {
  if (!c.queued) return [];
  if (c.waitReason) return "taskId" in c.waitReason ? [c.waitReason.taskId] : [];
  // Only pre-waitReason history needs the old dependency links. A new
  // scheduler always sends requireVerified, even when it is false.
  if (c.requireVerified !== undefined) return [];
  return (c.dependsOn ?? []).filter((id) => {
    const dep = byId.get(id)?.card;
    return !dep || dep.status !== "done" || dep.reviewId || dep.approved === false || dep.expired || dep.verification?.passed === false;
  });
}

export function waitText(c: Card, byId: TaskIndex): string {
  const reason = c.waitReason;
  if (!reason) {
    const ids = blockedBy(c, byId);
    const number = byId.get(ids[0])?.task.number;
    return number ? "等待 #" + number + (ids.length > 1 ? " 等" : "") : "排队中";
  }
  return waitReasonText(reason, byId);
}

export function quotaResumeText(reason: Extract<WaitReason, { kind: "quota_resume" }>) {
  const due = new Date(reason.retryAt);
  const day = due.toDateString() === new Date().toDateString() ? "" : (due.getMonth() + 1) + "月" + due.getDate() + "日 ";
  const time = due.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  return { waiting: "等待 " + who(reason.agentId).name + " 额度恢复", plan: "预计 " + day + time + " 自动续做" };
}

export function waitReasonText(reason: WaitReason, byId?: TaskIndex | number): string {
  if ("taskId" in reason) {
    const task = typeof byId === "number" ? byId : byId?.get(reason.taskId)?.task.number ?? reason.taskId;
    const action = { verification: "完成测试", approval: "批准合并", files: "释放文件", dependency: "完成任务" };
    return "等待 #" + task + " " + action[reason.kind];
  }
  switch (reason.kind) {
    case "member": return "等待 " + who(reason.agentId).name + " 空闲";
    case "external_files": {
      const holder = reason.holder;
      if (!holder) return "等待其他对话释放文件";
      if (holder.source === "claim") return "等待对话「" + holder.leader + "」释放 " + holder.paths.join("、") + " 的写锁";
      return "等待另一组长 " + who(holder.leader).name + " 释放 " + (holder.paths.join("、") || "工作区") + " 的写锁（#" + holder.taskId + "）";
    }
    case "quota": return "等待模型额度恢复";
    case "stalled": return who(reason.agentId).name + " 已无输出超过 " + reason.minutes + " 分钟，疑似停滞";
    case "quota_resume": {
      const { waiting, plan } = quotaResumeText(reason);
      return waiting + "（" + plan + "）";
    }
    case "capacity": return "等待并发名额";
    case "desktop": return "等待桌面空闲";
    case "preparing": return "正在检查启动条件";
  }
}

// Normally retries are sequential. Parallel resubmissions must not hide work
// still awaiting approval, execution or a free slot behind a completed sibling.
const priority = (c: Card) => (c.reviewId ? 3 : c.status === "running" ? (c.queued ? 1 : 2) : 0);

const seconds = (c: Card) => c.left && !c.began ? 0 : c.durationSec ?? (c.endedAt === undefined ? 0 : Math.max(0, c.endedAt - c.startedAt) / 1000);

export function deriveTasks(cards: Card[]) {
  const byId: TaskIndex = new Map();
  const groups = new Map<string, DispatchTask>();
  const counts = { running: 0, waiting: 0, review: 0, partial: 0, failed: 0, cancelled: 0, done: 0 };
  let passed = 0,
    reworks = 0,
    retries = 0,
    liveTokens = 0;
  for (const card of cards) {
    const id = card.parentId ?? card.id;
    let task = groups.get(id);
    if (!task) {
      const state = taskState(card);
      task = { id, number: groups.size + 1, attempts: [], current: card, state, category: state.tone, seconds: 0, starts: [] };
      groups.set(id, task);
    } else if (priority(card) >= priority(task.current)) {
      task.current = card;
      task.state = taskState(card);
    }
    task.attempts.push(card);
    if (card.status === "running") {
      if (!card.queued) task.starts.push(card.startedAt);
      liveTokens += card.liveTokens ?? 0;
    } else task.seconds += seconds(card);
    byId.set(card.id, { task, card });
    if (card.attemptKind === "rework") reworks++;
    if (card.attemptKind === "retry") retries++;
  }
  const tasks = [...groups.values()];
  for (const task of tasks) {
    task.category = task.current.reviewId ? "review" : task.state.tone;
    counts[task.category]++;
    if (task.category === "done" && task.current.verdict?.pass) passed++;
  }
  return { tasks, byId, counts, passed, reworks, retries, liveTokens };
}

export interface Activity {
  kind: "cmd" | "tool" | "say" | "file" | "error";
  text: string;
  t: number;
}

export function deriveCards(events: RunEvent[]): Card[] {
  const cards: Card[] = [];
  const byId = new Map<string, Card>();
  const rootCounts = new Map<string, number>();
  const retryCounts = new Map<string, number>();
  const previous = new Map<string, Card>();
  const eligible = new Map<string, Card>();
  let turnStart = 0;
  let transferStart = 0;
  const finished = new FinishedTasks();
  const leave = (c: Card) => Object.assign(c, { left: true, interrupted: false, status: "cancelled", queued: false, reviewId: undefined, error: undefined });
  for (const ev of events) {
    finished.accept(ev);
    if (ev.k === "delegate") {
      // Older logs lack retryOf. Only link a clear follow-up to the same
      // member's most recent unsuccessful attempt in this turn.
      let parent = ev.parentId ? byId.get(ev.parentId) : undefined;
      if (!ev.parentId && ev.queued === undefined && /\b(fix|fixes|rework|revise|retry)\b|修复|返工|修改上次|修正|重试/i.test(ev.task.slice(0, 400))) {
        const last = previous.get(ev.who);
        if (last && taskState(last).tone === "failed") parent = last;
      }
      let label: string;
      let parentId: string | undefined;
      let attemptKind: Card["attemptKind"];
      if (ev.mode === "discuss") {
        label = "组长·副组长 讨论";
      } else if (parent || ev.parentId) {
        // The original submission is missing if older work could not be read.
        parentId = parent?.parentId ?? parent?.id ?? ev.parentId!;
        const n = (retryCounts.get(parentId) ?? 1) + 1;
        retryCounts.set(parentId, n);
        // Failed execution (e.g. timeout) is a retry even if the task says "fix".
        if (parent) attemptKind = parent.status === "done" || parent.verdict?.pass === false ? "rework" : "retry";
        const kind = attemptKind === "rework" ? "修复" : attemptKind === "retry" ? "重试" : "再次委派";
        label = `${ev.who === "codex" ? "GPT" : who(ev.who).name} ${kind} #${n}`;
      } else {
        const count = (rootCounts.get(ev.who) ?? 0) + 1;
        rootCounts.set(ev.who, count);
        label = `${ev.who === "codex" ? "GPT" : who(ev.who).name} ${ev.who === "codex" ? "单元" : "任务"} ${count}`;
      }
      const c: Card = {
        id: ev.id,
        who: ev.who,
        queued: ev.queued,
        began: !ev.queued,
        requireVerified: ev.requireVerified,
        selection: ev.selection,
        dependsOn: ev.dependsOn,
        task: ev.task,
        mode: ev.mode,
        status: "running",
        startedAt: ev.t,
        files: [],
        activity: [],
        label,
        parentId,
        attemptKind,
      };
      if (c.mode !== "discuss") previous.set(c.who, c);
      cards.push(c);
      byId.set(ev.id, c);
    } else if (ev.k === "rework") {
      const c = byId.get(ev.id);
      if (c) c.rework = ev.rework;
    } else if (ev.k === "task_interrupted") {
      // The record can come again after the project was moved, when this turn is long over.
      let c = byId.get(ev.id) ?? cards.find((card) => card.id === ev.id);
      if (finished.has(ev.id)) {
        if (c) leave(c).waitReason = ev.waitReason;
        continue;
      }
      if (!c) {
        c = { id: ev.id, task: ev.task, who: ev.who, status: "failed", label: who(ev.who).name,
          files: [], activity: [], startedAt: ev.at };
        byId.set(ev.id, c);
        cards.push(c);
      }
      Object.assign(c, { interrupted: true, status: "failed", queued: false, reviewId: undefined, waitReason: ev.waitReason,
        fileReviews: ev.fileReviews ?? c.fileReviews, endedAt: ev.at, error: ev.reason });
    } else if (ev.k === "task_wait") {
      const c = byId.get(ev.id);
      if (c && (c.queued || ev.waitReason.kind === "stalled")) c.waitReason = ev.waitReason;
    } else if (ev.k === "task_responsive") {
      const c = byId.get(ev.id);
      if (c?.waitReason?.kind === "stalled") c.waitReason = undefined;
    } else if (ev.k === "task_suspended") {
      const c = byId.get(ev.id);
      if (c) Object.assign(c, { suspended: true, status: "cancelled", queued: false, endedAt: ev.t, durationSec: 0,
        waitReason: { kind: "verification", taskId: ev.cause } });
    } else if (ev.k === "task_started") {
      const c = byId.get(ev.id);
      if (c) {
        c.queued = false;
        c.began = true;
        c.waitReason = undefined;
        c.selection = ev.selection ?? c.selection;
        if (ev.who && c.who !== ev.who) {
          if (previous.get(c.who) === c) previous.delete(c.who);
          c.who = ev.who;
          c.label = who(ev.who).name + " · 改派";
          if (c.mode !== "discuss") previous.set(c.who, c);
        }
        c.startedAt = ev.t;
      }
    } else if (ev.k === "verification") {
      const c = byId.get(ev.id);
      if (c) {
        if (ev.source === "preflight" || (!ev.source && ev.command === "隔离副本预检")) c.preflight = ev;
        else c.verification = ev;
        if (ev.fileReviews) c.fileReviews = ev.fileReviews;
      }
    } else if (ev.k === "task_review_progress") {
      const c = byId.get(ev.id);
      if (c) c.fileReviews = ev.fileReviews;
    } else if (ev.k === "task_review") {
      const c = byId.get(ev.id);
      if (c) {
        c.reviewId = undefined;
        c.approved = ev.approved;
        if (ev.fileReviews) c.fileReviews = ev.fileReviews;
      }
    } else if (ev.k === "delegate_detached") {
      const c = byId.get(ev.id);
      if (c) c.detached = true;
    } else if (ev.k === "worker_tokens") {
      const c = byId.get(ev.id);
      if (c) c.liveTokens = ev.tokens;
    } else if (ev.k === "worker") {
      byId.get(ev.id)?.activity.push(ev);
    } else if (ev.k === "delegate_result") {
      const c = byId.get(ev.id);
      if (!c) continue;
      if (c.mode !== "discuss" && !c.verdict) eligible.set(c.id, c);
      Object.assign(c, {
        status: ev.ok ? "done" : ev.status === "cancelled" ? "cancelled" : "failed",
        detached: false,
        queued: false,
        waitReason: undefined,
        reviewId: ev.reviewId,
        fileReviews: ev.fileReviews,
        endedAt: ev.t,
        durationSec: ev.durationSec,
        tokens: ev.tokens,
        cachedTokens: ev.cachedTokens,
        outputTokens: ev.outputTokens,
        missingUsage: ev.missingUsage,
        files: ev.files,
        error: ev.error,
        answer: ev.answer,
        model: ev.model,
        resumed: ev.resumed,
      });
    } else if (ev.k === "verdict") {
      const c = ev.id ? eligible.get(ev.id) : eligible.size === 1 ? eligible.values().next().value : undefined;
      if (c) {
        c.verdict = { pass: ev.pass, text: ev.text };
        eligible.delete(c.id);
      }
    } else if (ev.k === "transfer") {
      // Imported task records remain readable, including old file decisions.
      // No old queue, review, or verification can resume on this computer.
      for (let i = transferStart; i < cards.length; i++) {
        const c = cards[i];
        c.waitReason = undefined;
        if (c.status === "running" || c.reviewId || taskState(c).tone === "waiting") {
          Object.assign(c, { status: "failed", interrupted: true, queued: false, detached: false,
            reviewId: undefined, endedAt: c.endedAt ?? ev.t });
        }
      }
      transferStart = cards.length;
      turnStart = cards.length;
      byId.clear();
      eligible.clear();
      previous.clear();
    } else if (ev.k === "exit") {
      for (let i = turnStart; i < cards.length; i++) {
        const c = cards[i];
        if (c.reviewId) {
          c.reviewId = undefined;
          c.expired = true;
        }
        if (c.status === "running")
          Object.assign(c, {
            status: ev.stopped ? "cancelled" : "failed",
            queued: false,
            waitReason: undefined,
            endedAt: ev.t,
            error: ev.redirect ? "已打断（打断并改向）" : ev.stopped ? "已手动停止" : "主进程已退出，委派被中断",
          });
        else if (c.interrupted && finished.has(c.id)) leave(c);
      }
      turnStart = cards.length;
      eligible.clear();
      previous.clear();
    }
  }
  return cards;
}

/**
 * Is the lead just waiting on delegated work (no model turn, no tokens) rather than working? True when a
 * delegation is still out and the lead's last action was that delegation or a wait tool.
 */
export function leadWaiting(events: RunEvent[]): boolean {
  let lastIsWait = false;
  const open = new Set<string>();
  for (const e of events) {
    if (e.k === "exit" || e.k === "transfer" || (e.k === "user" && !e.steer)) {
      open.clear();
      lastIsWait = false;
    } else if (e.k === "delegate") {
      open.add(e.id);
      lastIsWait = e.blocking !== false;
    } else if (e.k === "delegate_result") open.delete(e.id);
    else if (e.k === "tool") lastIsWait = /(^|__)(wait_delegation|wait_for_files|wait_any|wait_all)$/.test(e.name);
    else if (e.k === "text") lastIsWait = false;
  }
  return open.size > 0 && lastIsWait;
}

/** The chat shows the latest pages, the dispatch panel all of the work. A page repeats the earlier records of unfinished tasks. */
export function allWork(before: RunEvent[], loaded: RunEvent[]): RunEvent[] {
  const last = before.at(-1)?.seq;
  return last === undefined ? loaded : [...before, ...loaded.filter((e) => e.seq > last)];
}

/** What a long conversation lists at first: its latest tasks and everything that is still open. */
export function recentTasks(tasks: DispatchTask[], limit = 8): DispatchTask[] {
  const begun = (t: DispatchTask) => t.attempts.at(-1)!.startedAt;
  const latest = new Set([...tasks].sort((a, b) => begun(b) - begun(a)).slice(0, limit));
  return tasks.filter((t) => latest.has(t) || !["done", "failed", "cancelled"].includes(t.category));
}

// Whole-conversation metadata already includes finished work in both roles.
// The records supply the breakdown and the fallback for old runs. In-progress
// token reports are not part of the saved totals yet.
export function dispatchUsage(model: ReturnType<typeof deriveTasks>, events: RunEvent[], meta: Pick<RunMeta, "tokens"|"cachedTokens"|"missingUsage">, details = true) {
  const blank = () => ({
    count: 0,
    tokens: 0,
    reported: false,
    cached: 0,
    missing: 0,
    seconds: 0,
    passed: 0,
    rework: 0,
    running: 0,
    queued: 0,
    review: 0,
    partial: 0,
    reverify: 0,
    failed: 0,
    cancelled: 0,
    led: false,
    since: undefined as number | undefined,
  });
  const members = new Map<string, ReturnType<typeof blank>>();
  const savedTotal = meta.tokens ? Object.values(meta.tokens).reduce((sum, n) => sum + n, model.liveTokens) : undefined;
  const savedReported = !!Object.keys(meta.tokens ?? {}).length || model.liveTokens > 0;
  const sum = (v?: Record<string, number>) => v && Object.values(v).reduce((total, n) => total + n, 0);
  const savedCache = sum(meta.cachedTokens),
    savedMissing = sum(meta.missingUsage);
  // The collapsed overview normally needs neither the event scan nor the breakdown.
  if (!details && savedTotal !== undefined)
    return { members, tools: 0, total: savedTotal, reported: savedReported, cached: savedCache ?? 0, missing: savedMissing ?? 0 };
  function member(id: string) {
    const current = members.get(id);
    if (current) return current;
    const entry = blank();
    members.set(id, entry);
    return entry;
  }
  let tools = 0;
  for (const e of events) {
    if (e.k === "tool") tools++;
    if (e.k === "result") {
      const p = member(e.who ?? "claude");
      p.tokens += e.tokens ?? 0;
      p.reported ||= e.tokens !== undefined;
      p.cached += e.cachedTokens ?? 0;
      p.missing += e.missingUsage ?? 0;
      p.led = true;
    }
  }
  for (const [id, value] of Object.entries(meta.tokens ?? {})) {
    const p = member(id);
    p.tokens = value;
    p.reported = true;
  }
  for (const task of model.tasks) {
    for (const c of task.attempts) {
      const p = member(c.who);
      p.count++;
      p.reported ||= c.tokens !== undefined || c.liveTokens !== undefined;
      p.cached += c.cachedTokens ?? 0;
      p.missing += c.missingUsage ?? 0;
      if (c.status === "running" || meta.tokens?.[c.who] === undefined) p.tokens += c.tokens ?? c.liveTokens ?? 0;
      p.seconds += seconds(c);
      if (c.status === "running") {
        if (c.queued) p.queued++;
        else {
          p.running++;
          p.since ??= c.startedAt;
        }
      }
      if (c.reviewId) p.review++;
      if (c.attemptKind === "rework") p.rework++;
    }
    // A resolved earlier failure remains in the timeline, not the current status.
    const p = member(task.current.who);
    if (task.category === "partial") p.partial++;
    if (task.category === "waiting" && task.current.verification?.status === "stale") p.reverify++;
    if (task.category === "failed") p.failed++;
    if (task.category === "cancelled") p.cancelled++;
    if (task.category === "done" && task.current.verdict?.pass) p.passed++;
  }
  const total = savedTotal ?? [...members.values()].reduce((sum, p) => sum + p.tokens, 0);
  for (const [id, n] of Object.entries(meta.cachedTokens ?? {})) member(id).cached = n;
  for (const [id, n] of Object.entries(meta.missingUsage ?? {})) member(id).missing = n;
  const cached = savedCache ?? [...members.values()].reduce((n, p) => n + p.cached, 0);
  const missing = savedMissing ?? [...members.values()].reduce((n, p) => n + p.missing, 0);
  const reported = savedReported || [...members.values()].some((p) => p.reported);
  return { members, tools, total, reported, cached, missing };
}

export interface AgentInfo {
  name: string;
  role: string;
  color: string;
  /** data URL of a user-supplied avatar */
  avatar?: string;
  /** API agent and its configured reasoning preference. */
  api?: AgentDef["openai"];
  defaultEffort?: string;
  brand?: string;
  logo?: string;
  /** runs Antigravity CLI (Gemini): its quota is the Google subscription's */
  agy?: boolean;
}

/** Display info per agent id; filled from the registry by setRegistry(). */
export const WHO: Record<string, AgentInfo> = {
  claude: { ...DEFAULT_CLAUDE_PROFILE },
  codex: { name: "ChatGPT", role: "实现 / 重构", color: "#19c37d" },
  deepseek: { name: "DeepSeek", role: "测试 / 文档 / 评审", color: "#5b7cff" },
};

export function who(id: string): AgentInfo {
  return WHO[id] ?? { name: id, role: "", color: "#9aa4b2" };
}

export const isAgyWho = (id: string) => !!WHO[id]?.agy;

/** Registry order (enabled agents), used for presence avatars. */
export let AGENT_ORDER: string[] = ["codex", "deepseek"];

export function setRegistry(list: AgentDef[], avatars: Record<string, string>, claudeProfile?: ClaudeProfile | null) {
  for (const id of Object.keys(WHO)) if (id !== "claude" && !list.some((a) => a.id === id)) delete WHO[id];
  WHO.claude = effectiveClaudeProfile(claudeProfile);
  for (const a of list) {
    WHO[a.id] = {
      name: a.name,
      role: a.role,
      color: a.color || "#9aa4b2",
      avatar: avatars[a.id],
      api: a.openai,
      defaultEffort: a.defaultEffort,
      brand: a.brand,
      logo: a.logo,
      agy: a.builtin === "gemini" || (a.type === "cli" && /(^|[\\/])agy(\.exe)?$/i.test(a.cli?.exe ?? "")),
    };
  }
  AGENT_ORDER = list.filter((a) => a.enabled).map((a) => a.id);
}

export function fmtSec(sec: number): string {
  if (!isFinite(sec) || sec < 0) return "—";
  const s = Math.round(sec);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export function turnUsageDetails({ tokens, cachedTokens, cacheCreationTokens, outputTokens, missingUsage, claudeMode, replyMode }: Extract<RunEvent, { k: "result" }>) {
  const choice = replyMode ?? claudeMode;
  const mode = choice && {
    auto: replyMode ? "自动识别为文字问答，省去工作室的工具说明。" : "自动识别为文字问答，未加载工具。",
    explicit: replyMode ? "按你的要求使用文字回答，省去工作室的工具说明。" : "按你的要求，未加载工具。",
    files: "单文件只读请求，省去工作室的分工说明。",
    normal: "工具按当前工作组和权限配置。",
    restored: "组长已恢复工具，两个阶段的用量合并显示。",
  }[choice];
  if (tokens === undefined || !Number.isFinite(tokens)) return mode;
  const fmt = (n: number) => n.toLocaleString("zh-CN");
  const rows = [(missingUsage ? "已知用量 " : "本轮合计 ") + fmt(tokens) + " tokens"];
  if (mode) rows.push(mode);
  const valid = (n?: number): n is number => n !== undefined && Number.isSafeInteger(n) && n >= 0;
  if (!missingUsage && valid(cachedTokens) && valid(cacheCreationTokens) && valid(outputTokens) &&
    cachedTokens + cacheCreationTokens + outputTokens <= tokens) {
    rows.push("缓存读取 " + fmt(cachedTokens), "缓存写入 " + fmt(cacheCreationTokens),
      "其他输入 " + fmt(tokens - cachedTokens - cacheCreationTokens - outputTokens), "输出 " + fmt(outputTokens));
    if (cachedTokens) rows.push("扣除已知缓存读取后 " + fmt(tokens - cachedTokens));
    rows.push("合计包含各次请求的上下文，用量不等于实际扣费。");
    return rows.join("\n");
  }
  if (cachedTokens !== undefined && cachedTokens > 0 && cachedTokens <= tokens) {
    rows.push("其中缓存读取 " + fmt(cachedTokens), "扣除已知缓存读取后 " + fmt(tokens - cachedTokens));
  }
  if (outputTokens !== undefined && outputTokens >= 0 && outputTokens <= tokens) rows.push("其中输出 " + fmt(outputTokens));
  return rows.join("\n");
}

export function usageLabel(tokens: number | undefined, missing = 0): string {
  if (tokens === undefined) return missing ? "用量未知" : "— tokens";
  return (missing ? "≥ " : "") + fmtTokens(tokens) + " tokens";
}

export function fmtTokens(n?: number): string {
  if (n === undefined) return "—";
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + "M";
  if (n >= 1000) return (n / 1000).toFixed(1) + "k";
  return String(n);
}

/** Tokens of a whole conversation, from its saved totals. */
export function savedUsageLabel(r: RunMeta) {
  const counts = Object.values(r.tokens ?? {});
  const missing = Object.values(r.missingUsage ?? {}).reduce((a, b) => a + b, 0);
  if (!counts.length && !missing) return "";
  return usageLabel(counts.length ? counts.reduce((a, b) => a + b, 0) : undefined, missing);
}
