import type { FileReview, RunEvent, RunMeta, WaitReason } from "./types";
import { FinishedTasks } from "./finishedTasks.ts";

export const actionLabels = {
  quota: "额度续做", stall: "疑似停滞",
  review: "交付审查", verification: "等待验证", question: "组长提问", approval: "操作审批",
  interrupted: "中断恢复", failed: "执行失败", conflict: "派工冲突",
} as const;
export type ActionKind = keyof typeof actionLabels;
export type ActionView = "pending" | "archived";
export interface ActionItem {
  key: string;
  runId: string;
  projectId?: string;
  thread: string;
  taskId?: string;
  taskNumber?: number;
  toolId?: string;
  kind: ActionKind;
  title: string;
  detail: string;
  since: number;
  archivedAt?: number;
  expiresAt?: number;
  stale?: boolean;
  seq: number;
  blocked: number;
  waitReason?: WaitReason;
  who?: string;
  recoveryAt?: number;
  canRedispatch?: boolean;
  native?: boolean;
  quotaPause?: RunMeta["quotaPause"];
  related?: ActionItem[];
  suspended?: number;
  manualHold?: boolean;
}
export interface ActionFilter {
  projectId?: string;
  kind?: ActionKind;
  sort?: "priority" | "oldest" | "newest" | "project" | "kind";
}
export interface ActionResult {
  changed?: string[];
  warning?: string;
  ticket?: string;
}
export type ActionCommand = "abandon" | "resume" | "redispatch" | "resolve";

const priority: Record<ActionKind, number> = { quota: 3, stall: 4, approval: 6, interrupted: 5, review: 4, verification: 3, question: 2, conflict: 1, failed: 0 };
// Parked downstream tasks count towards the impact, but only live waiters
// prevent acknowledgement. Acknowledgement never releases a parked task.
export const affectedTasks = (item: ActionItem) => item.blocked + (item.suspended ?? 0);

export function filterActions(items: ActionItem[], filter: ActionFilter, projects?: Map<string, string>) {
  const name = (a: ActionItem) => projects?.get(a.projectId ?? "") ?? a.projectId ?? "";
  const time = (a: ActionItem) => a.archivedAt ?? a.since;
  return items.filter((a) => (!filter.projectId || filter.projectId === (a.projectId || "legacy")) &&
    (!filter.kind || filter.kind === a.kind)).sort((a, b) => {
    if (filter.sort === "oldest") return time(a) - time(b);
    if (filter.sort === "newest") return time(b) - time(a);
    if (filter.sort === "project" && name(a) !== name(b)) return name(a).localeCompare(name(b), "zh");
    if (filter.sort === "kind" && a.kind !== b.kind) return priority[b.kind] - priority[a.kind];
    if (a.archivedAt !== undefined && b.archivedAt !== undefined) return b.archivedAt - a.archivedAt;
    return b.blocked - a.blocked || priority[b.kind] - priority[a.kind] || a.since - b.since;
  });
}

const NOTICE_WINDOW = 120_000;

// The same thread can have several unrelated unresolved alerts. Match the
// exact action triggered by this batch, including a grouped secondary card.
export class NoticeBatch {
  private keys = new Set<string>();

  add(runId: string, e: RunEvent) {
    let key: string | undefined;
    if (e.k === "task_wait") {
      const wait = e.waitReason;
      if (wait.kind === "stalled") key = "stall:" + e.id;
      if (wait.kind === "external_files") key = "conflict:" + e.id;
      if (wait.kind === "verification") key = "verification:" + wait.taskId;
    } else if ((e.k === "rework" && e.rework.state === "held") ||
        (e.k === "verification" && !e.passed && e.source !== "preflight" && e.command !== "隔离副本预检")) {
      key = "verification:" + e.id;
    }
    if (!key) return false;
    this.keys.add(JSON.stringify([runId, key]));
    return true;
  }

  has(item: ActionItem) {
    const matches = (a: ActionItem) => this.keys.has(JSON.stringify([a.runId, a.key]));
    return matches(item) || !!item.related?.some(matches);
  }
}

export class NoticeGate {
  private sent = new Map<string, number>();

  allow(project: string, cause: string, now = Date.now()) {
    for (const [k, at] of this.sent) if (now - at >= NOTICE_WINDOW || now < at) this.sent.delete(k);
    const key = JSON.stringify([project, cause]);
    if (this.sent.has(key)) return false;
    this.sent.set(key, now);
    return true;
  }
}

// Never merge independently actionable decisions by matching their display
// text. Stable task/owner identities survive rerenders and different threads.
export function causeOf(item: ActionItem) {
  const w = item.waitReason;
  if (item.kind === "conflict" && w?.kind === "external_files" && w.holder?.runId)
    return "lease:" + w.holder.runId + ":" + (w.holder.taskId || w.holder.paths.slice().sort().join("|"));
  if (item.kind === "stall" && w?.kind === "stalled") return "stall:" + w.agentId;
  if (item.kind === "verification" && item.taskId) return "verification:" + item.runId + ":" + item.taskId;
  return undefined;
}

export function coalesceActions(items: ActionItem[]): ActionItem[] {
  const groups = new Map<string, ActionItem>();
  const out: ActionItem[] = [];
  // Threads are normally returned by last activity, not by alert time.
  for (const item of [...items].sort((a, b) => a.since - b.since)) {
    const cause = causeOf(item);
    if (!cause) { out.push(item); continue; }
    const key = JSON.stringify([item.projectId ?? item.runId, cause]);
    const first = groups.get(key);
    if (first && Math.abs(item.since - first.since) < NOTICE_WINDOW) {
      (first.related ??= []).push(item);
      first.blocked += item.blocked + 1;
    } else {
      const copy = { ...item };
      groups.set(key, copy);
      out.push(copy);
    }
  }
  return out;
}

export const deniedCommand = (preview: string) =>
  /denied|not allowed|permission|don't ask mode|requires approval/i.test(preview) && !/exit code/i.test(preview);

type Entry = Omit<ActionItem, "thread" | "runId" | "projectId" | "blocked">;
type ActionRun = Pick<RunMeta, "id" | "title" | "projectId" | "status" | "startedAt" | "endedAt" | "archivedAt">;
const failureLifetime = 24 * 60 * 60 * 1000;
type Brief = { title: string; who: string; seq: number; number: number };
const short = (s: string) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, 180);
const reviewDetail = (files?: FileReview[]) => {
  if (!files?.length) return "等待批准合并";
  const pending = files.filter((f) => f.status === "pending").length;
  const written = files.filter((f) => f.status === "approved_written" || f.status === "needs_reverify").length;
  return `已提交 ${files.length} 个文件 · 已写入 ${written} · 待审 ${pending}`;
};

/** One incremental index per conversation. Never retain worker logs, file bytes,
 * full command lines or complete assistant messages in the global view. */
export class ActionIndex {
  private open = new Map<string, Entry>();
  private priorApprovals = new Map<string, Entry>();
  private handled: Entry[] = [];
  private tasks = new Map<string, Brief>();
  private waits = new Map<string, { reason: WaitReason; since: number; seq: number }>();
  private commands = new Map<string, { text: string; seq: number }>();
  private question?: { text: string; seq: number; since: number };
  private lastExit = 0;
  private lastExitAt = 0;
  private betweenTurns = false;
  private resolvedRun = -1;
  private taskCount = 0;
  private finished = new FinishedTasks();
  lastSeq = 0;

  accept(e: RunEvent) {
    if (e.seq <= this.lastSeq) return;
    this.lastSeq = e.seq;
    this.finished.accept(e);
    // Imported conversations have no live tools, leases, approvals or dispatch
    // journal. Keep historical task numbering, but no actionable references.
    if (e.k === "transfer") {
      this.open.clear();
      this.priorApprovals.clear();
      this.tasks.clear();
      this.waits.clear();
      this.commands.clear();
      this.question = undefined;
      this.betweenTurns = false;
      this.lastExit = e.seq;
      this.lastExitAt = e.t;
      this.resolvedRun = e.seq;
      return;
    }
    // A peer cannot answer a question or dismiss a pending permission request.
    if (e.k === "user" && e.projectFrom) return;
    // A new turn supersedes old failures and permission errors, including
    // redirects and silent retries that do not start with a user message.
    if (this.betweenTurns && ["user", "init", "tool", "delegate", "text", "result", "exit"].includes(e.k)) {
      for (const [key, item] of this.open) {
        if (item.kind === "interrupted") continue;
        // Granting a permission can redirect the lead before its resolution
        // arrives. Retain just the short description for the archive.
        if (item.kind === "approval" && !item.native) this.priorApprovals.set(key, item);
        this.open.delete(key);
      }
      this.betweenTurns = false;
    }
    const add = (key: string, kind: ActionKind, title: string, detail: string, extra: Partial<Entry> = {}) => {
      const prev = this.open.get(key);
      this.open.set(key, { key, kind, title: short(title), detail: short(detail), since: prev?.since ?? e.t, seq: e.seq, ...extra });
    };
    const task = (id: string, kind: ActionKind, detail: string, extra: Partial<Entry> = {}) => {
      const brief = this.tasks.get(id);
      add(kind + ":" + id, kind, brief?.title ?? "委派 " + id, detail,
        { taskId: id, taskNumber: brief?.number, seq: brief?.seq ?? e.seq, who: brief?.who, ...extra });
    };
    switch (e.k) {
      case "delegate":
        if (e.recoveryOf) this.open.delete("interrupted:" + e.recoveryOf);
        this.tasks.set(e.id, { title: short(e.task), who: e.who, seq: e.seq,
          number: (e.parentId ? this.tasks.get(e.parentId)?.number : undefined) ?? ++this.taskCount });
        if (e.parentId) {
          for (const kind of ["failed", "verification"]) this.open.delete(kind + ":" + e.parentId);
          // The successor owns the next review. Do not recreate the old alert from a dependent.
          for (const [id, wait] of this.waits)
            if (wait.reason.kind === "verification" && wait.reason.taskId === e.parentId) this.waits.delete(id);
        }
        break;
      case "task_responsive":
        this.waits.delete(e.id);
        this.open.delete("stall:" + e.id);
        break;
      case "task_suspended": {
        this.waits.delete(e.id);
        this.open.delete("conflict:" + e.id);
        const root = this.open.get("verification:" + e.cause);
        if (root) root.suspended = (root.suspended ?? 0) + 1;
        break;
      }
      case "task_wait":
        if (e.waitReason.kind === "stalled") {
          task(e.id, "stall", e.waitReason.probe === "gone" ? "成员进程已退出，正在等待结果" : "已完成本地探测，收到新输出后提醒会自动消失",
            { waitReason: e.waitReason, since: e.waitReason.since });
        }
        this.waits.set(e.id, { reason: e.waitReason, since: e.t, seq: e.seq });
        if (e.waitReason.kind === "external_files")
          task(e.id, "conflict", "已安全排队，可取消本次派工", { waitReason: e.waitReason });
        else this.open.delete("conflict:" + e.id);
        break;
      case "task_started":
      case "delegate_result": {
        this.open.delete("stall:" + e.id);
        this.waits.delete(e.id);
        this.open.delete("conflict:" + e.id);
        if (e.k === "task_started" || e.ok || e.status === "cancelled") this.open.delete("failed:" + e.id);
        const brief = this.tasks.get(e.id);
        if (brief && e.who) brief.who = e.who;
        if (e.k === "task_started") break;
        if (e.reviewId) task(e.id, "review", reviewDetail(e.fileReviews));
        else if (!e.ok && e.status !== "cancelled") task(e.id, "failed", e.error || "委派失败，等待处理");
        break;
      }
      case "task_review_progress":
        task(e.id, "review", reviewDetail(e.fileReviews));
        break;
      case "rework": {
        const r = e.rework;
        if (r.state === "held") {
          this.open.delete("failed:" + e.id);
          task(e.id, "verification", "自动返工 " + r.attempt + "/" + r.max + " 已挂起 · " + r.reason +
            " · " + (r.failure.cases[0] || r.failure.trace[0] || "请人工核对"), { manualHold: true });
        } else this.open.delete("verification:" + e.id);
        break;
      }
      case "task_review":
        this.open.delete("review:" + e.id);
        if (!e.approved) this.open.delete("verification:" + e.id);
        break;
      case "verification":
        if (e.source === "preflight" || e.command === "隔离副本预检") break;
        if (e.status === "stale" || !e.passed)
          task(e.id, "verification", (e.status === "stale" ? "验证已过期 · " : "验证未通过 · ") + e.summary, { stale: e.status === "stale" });
        else {
          this.open.delete("verification:" + e.id);
          for (const [id, wait] of this.waits)
            if (wait.reason.kind === "verification" && wait.reason.taskId === e.id) this.waits.delete(id);
        }
        break;
      case "task_interrupted":
        this.open.delete("stall:" + e.id);
        this.waits.delete(e.id);
        for (const kind of ["review", "failed", "verification", "conflict"]) this.open.delete(kind + ":" + e.id);
        // Older versions recorded it again after the turn, see FinishedTasks.
        if (this.isFinished(e.id)) break;
        task(e.id, "interrupted", e.reason + (e.fileReviews?.length ? " · " + reviewDetail(e.fileReviews) : ""),
          { title: short(e.task), who: e.who, recoveryAt: e.at, since: e.at, waitReason: e.waitReason });
        break;
      case "verdict":
        if (e.id && !e.pass) task(e.id, "failed", e.text || "审查未通过");
        if (e.id && e.pass) this.open.delete("failed:" + e.id);
        break;
      case "tool":
        this.question = undefined;
        if (e.name === "Bash" || e.name === "PowerShell")
          this.commands.set(e.id, { text: short(e.description || (!e.cmd && e.summary) || e.name + " 命令"), seq: e.seq });
        if (/(AskUserQuestion|request_user_input)$/.test(e.name))
          add("question:" + e.id, "question", e.summary || "组长正在等待答复", "请在原对话中回复", { toolId: e.id });
        break;
      case "tool_result": {
        const command = this.commands.get(e.id);
        if (command && e.isError && deniedCommand(e.preview))
          add("approval:" + e.id, "approval", command.text, "命令被拦截，需在原对话确认权限", { toolId: e.id, seq: command.seq });
        this.open.delete("question:" + e.id);
        this.commands.delete(e.id);
        break;
      }
      case "attention":
        if (e.open) add("native:" + e.id, "approval", e.title || "等待授权", "请在系统确认窗口中处理", { native: true });
        else this.open.delete("native:" + e.id);
        break;
      case "text":
      case "result": {
        // A successful receipt points to the original reply. Don't turn a
        // progress question into a pending action or jump to the usage bar.
        if (e.k === "result" && e.ok && e.answerSeq !== undefined) {
          if (e.answerSeq !== this.question?.seq) this.question = undefined;
          break;
        }
        const tail = e.text?.trim().split("\n").at(-1)?.trim();
        if (tail) this.question = /[?？]$|^请(你)?(确认|选择|决定|回复)/.test(tail) ? { text: short(tail), since: e.t, seq: e.seq } : undefined;
        break;
      }
      case "user":
        this.question = undefined;
        for (const [key, entry] of this.open) if (entry.kind === "question") this.open.delete(key);
        break;
      case "exit":
        for (const [key, entry] of this.open) if (entry.kind === "stall") this.open.delete(key);
        this.lastExit = e.seq;
        this.lastExitAt = e.t;
        this.betweenTurns = true;
        for (const [key, entry] of this.open)
          if (entry.kind === "review" || entry.kind === "conflict" || entry.native || (entry.kind === "interrupted" && this.isFinished(entry.taskId!))) this.open.delete(key);
        if (this.question && !e.stopped && e.code === 0 && ![...this.open.values()].some(a => a.kind === "question"))
          add("question:lead", "question", this.question.text, "组长等待你的答复", { since: this.question.since, seq: this.question.seq });
        this.question = undefined;
        this.waits.clear();
        this.commands.clear();
        this.tasks.clear();
        break;
      case "action_resolved": {
        // Replay existing v2.2.0 events. Multiple questions in a thread may
        // share a key, so each archive record belongs to its resolution event.
        const entry = this.open.get(e.key) ?? this.priorApprovals.get(e.key);
        const wholeRun = e.key === "run:" + this.lastExit;
        if (!e.decision || e.decision === "resolve") {
          const key = "archived:" + e.seq;
          if (entry) this.handled.push({ ...entry, key, archivedAt: e.t });
          else if (wholeRun && this.lastExit !== this.resolvedRun)
            this.handled.push({ key, archivedAt: e.t, kind: "failed", title: "", detail: "组长执行失败",
              since: this.lastExitAt || e.t, seq: this.lastExit });
        }
        this.open.delete(e.key);
        this.priorApprovals.delete(e.key);
        if (wholeRun || entry?.kind === "failed" || entry?.kind === "verification" || entry?.kind === "interrupted")
          this.resolvedRun = this.lastExit;
        break;
      }
    }
  }

  /** The lead ended the turn of this task properly, so an interruption of it asks nothing of the user. */
  isFinished(taskId: string) {
    return this.finished.has(taskId);
  }

  hasInlineApproval(key: string) {
    const entry = this.open.get(key) ?? this.priorApprovals.get(key);
    return entry?.kind === "approval" && !entry.native;
  }

  archived(meta: Pick<RunMeta, "id" | "title" | "projectId">): ActionItem[] {
    return this.handled.map(entry => ({ ...entry, title: entry.title || meta.title,
      runId: meta.id, projectId: meta.projectId, thread: meta.title, blocked: 0 }));
  }

  // The replay index also reconstructs historical decisions for the original
  // thread. Only current, actionable entries belong in the global badge.
  pending(meta: ActionRun, now = Date.now()): ActionItem[] {
    if (meta.archivedAt != null) return [];
    const result: ActionItem[] = [];
    for (const item of this.list(meta)) {
      if (item.kind === "interrupted") {
        result.push(item);
        continue;
      }
      if (meta.status === "done" || meta.status === "stopped" || meta.status === "interrupted") continue;
      // Punctuation in an assistant message is not a request for user input.
      if (item.key === "question:lead") continue;
      const error = item.kind === "failed" || item.kind === "verification";
      if (meta.status === "failed" && !error) continue;
      if (error && !item.blocked && !(item.stale && meta.status === "running")) {
        const since = meta.status === "failed" ? meta.endedAt ?? (this.lastExitAt || item.since) : item.since;
        item.expiresAt = since + failureLifetime;
        if (now >= item.expiresAt) continue;
      }
      result.push(item);
    }
    return result;
  }

  list(meta: ActionRun): ActionItem[] {
    const out = new Map<string, ActionItem>();
    const ref = { runId: meta.id, projectId: meta.projectId, thread: meta.title };
    for (const [key, entry] of this.open) {
      if (entry.kind === "verification" && this.open.has("review:" + entry.taskId)) continue;
      out.set(key, { ...entry, ...ref, blocked: 0 });
    }
    for (const { reason, since, seq } of this.waits.values()) {
      if (!("taskId" in reason)) continue;
      let id = reason.taskId;
      let root = reason;
      const seen = new Set<string>();
      while (!seen.has(id)) {
        seen.add(id);
        const upstream = this.waits.get(id)?.reason;
        if (!upstream || !("taskId" in upstream)) break;
        id = upstream.taskId;
        root = upstream;
      }
      const kind = root.kind === "verification" ? "verification" : "review";
      const key = kind + ":" + id;
      const existing = out.get("stall:" + id) ?? out.get("conflict:" + id) ?? out.get(key) ?? out.get("interrupted:" + id) ?? out.get("failed:" + id) ?? out.get("review:" + id);
      if (!existing && root.kind === "verification") {
        const brief = this.tasks.get(id);
        out.set(key, { ...ref, key, kind, taskId: id, taskNumber: brief?.number, title: brief?.title ?? "前置任务 " + id, who: brief?.who,
          detail: "等待在原项目完成测试", blocked: 0, seq: brief?.seq ?? seq, since });
      }
      const target = existing ?? out.get(key);
      if (target) {
        target.blocked++;
        target.waitReason ??= root;
      }
    }
    if ((meta.status === "interrupted" || meta.status === "failed") && this.lastExit !== this.resolvedRun &&
        ![...out.values()].some(a => a.kind === "interrupted" || (meta.status === "failed" && (a.kind === "failed" || a.kind === "verification"))))
      out.set("run", { ...ref, key: "run:" + this.lastExit, kind: meta.status, title: meta.title,
        detail: meta.status === "failed" ? "组长执行失败" : "上次对话意外退出，需核对当前工作区", since: meta.endedAt ?? meta.startedAt,
        seq: this.lastExit, blocked: 0 });
    return [...out.values()];
  }
}
