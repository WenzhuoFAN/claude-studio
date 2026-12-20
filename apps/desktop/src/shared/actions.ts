import type { FileReview, RunEvent, RunMeta, WaitReason } from "./types";

export const actionLabels = {
  review: "交付审查", verification: "等待验证", question: "组长提问", approval: "操作审批",
  interrupted: "中断恢复", failed: "执行失败", conflict: "派工冲突",
} as const;
export type ActionKind = keyof typeof actionLabels;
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
  seq: number;
  blocked: number;
  waitReason?: WaitReason;
  who?: string;
  recoveryAt?: number;
  canRedispatch?: boolean;
  native?: boolean;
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

const priority: Record<ActionKind, number> = { approval: 6, interrupted: 5, review: 4, verification: 3, question: 2, conflict: 1, failed: 0 };
export function filterActions(items: ActionItem[], filter: ActionFilter, projects?: Map<string, string>) {
  const name = (a: ActionItem) => projects?.get(a.projectId ?? "") ?? a.projectId ?? "";
  return items.filter((a) => (!filter.projectId || filter.projectId === (a.projectId || "legacy")) &&
    (!filter.kind || filter.kind === a.kind)).sort((a, b) => {
    if (filter.sort === "oldest") return a.since - b.since;
    if (filter.sort === "newest") return b.since - a.since;
    if (filter.sort === "project" && name(a) !== name(b)) return name(a).localeCompare(name(b), "zh");
    if (filter.sort === "kind" && a.kind !== b.kind) return priority[b.kind] - priority[a.kind];
    return b.blocked - a.blocked || priority[b.kind] - priority[a.kind] || a.since - b.since;
  });
}

export const deniedCommand = (preview: string) =>
  /denied|not allowed|permission|don't ask mode|requires approval/i.test(preview) && !/exit code/i.test(preview);

type Entry = Omit<ActionItem, "thread" | "runId" | "projectId" | "blocked">;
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
  private tasks = new Map<string, Brief>();
  private waits = new Map<string, { reason: WaitReason; since: number; seq: number }>();
  private commands = new Map<string, { text: string; seq: number }>();
  private question?: { text: string; seq: number; since: number };
  private lastExit = 0;
  private resolvedRun = 0;
  private taskCount = 0;
  lastSeq = 0;

  accept(e: RunEvent) {
    if (e.seq <= this.lastSeq) return;
    this.lastSeq = e.seq;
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
        if (e.parentId) for (const kind of ["failed", "verification"]) this.open.delete(kind + ":" + e.parentId);
        break;
      case "task_wait":
        this.waits.set(e.id, { reason: e.waitReason, since: e.t, seq: e.seq });
        if (e.waitReason.kind === "external_files")
          task(e.id, "conflict", "已安全排队，可取消本次派工", { waitReason: e.waitReason });
        else this.open.delete("conflict:" + e.id);
        break;
      case "task_started":
      case "delegate_result": {
        this.waits.delete(e.id);
        this.open.delete("conflict:" + e.id);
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
      case "task_review":
        this.open.delete("review:" + e.id);
        if (!e.approved) this.open.delete("verification:" + e.id);
        break;
      case "verification":
        if (e.source === "preflight" || e.command === "隔离副本预检") break;
        if (e.status === "stale" || !e.passed)
          task(e.id, "verification", (e.status === "stale" ? "验证已过期 · " : "验证未通过 · ") + e.summary);
        else {
          this.open.delete("verification:" + e.id);
          for (const [id, wait] of this.waits)
            if (wait.reason.kind === "verification" && wait.reason.taskId === e.id) this.waits.delete(id);
        }
        break;
      case "task_interrupted":
        this.waits.delete(e.id);
        for (const kind of ["review", "failed", "verification", "conflict"]) this.open.delete(kind + ":" + e.id);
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
          this.commands.set(e.id, { text: short(e.description || e.cmd || e.summary), seq: e.seq });
        if (/(AskUserQuestion|request_user_input)$/.test(e.name))
          add("question:" + e.id, "question", e.summary || "组长正在等待答复", "请在原对话中回复", { toolId: e.id });
        break;
      case "tool_result": {
        const command = this.commands.get(e.id);
        if (command && e.isError && deniedCommand(e.preview))
          add("approval:" + e.id, "approval", command.text, "命令被拦截，需在原对话确认权限", { toolId: e.id, seq: command.seq });
        if (!e.isError) this.open.delete("question:" + e.id);
        this.commands.delete(e.id);
        break;
      }
      case "attention":
        if (e.open) add("native:" + e.id, "approval", e.title || "等待授权", "请在系统确认窗口中处理", { native: true });
        else this.open.delete("native:" + e.id);
        break;
      case "text":
      case "result": {
        const tail = e.text?.trim().split("\n").at(-1)?.trim();
        if (tail) this.question = /[?？]$|^请(你)?(确认|选择|决定|回复)/.test(tail) ? { text: short(tail), since: e.t, seq: e.seq } : undefined;
        break;
      }
      case "user":
        this.question = undefined;
        for (const [key, entry] of this.open) if (entry.kind === "question") this.open.delete(key);
        break;
      case "exit":
        this.lastExit = e.seq;
        for (const [key, entry] of this.open) if (entry.kind === "review" || entry.kind === "conflict" || entry.native) this.open.delete(key);
        if (this.question && !e.stopped && e.code === 0 && ![...this.open.values()].some(a => a.kind === "question"))
          add("question:lead", "question", this.question.text, "组长等待你的答复", { since: this.question.since, seq: this.question.seq });
        this.question = undefined;
        this.waits.clear();
        this.commands.clear();
        this.tasks.clear();
        break;
      case "action_resolved":
        this.open.delete(e.key);
        this.resolvedRun = this.lastExit;
        break;
    }
  }

  list(meta: Pick<RunMeta, "id" | "title" | "projectId" | "status" | "startedAt" | "endedAt">): ActionItem[] {
    const out = new Map<string, ActionItem>();
    const ref = { runId: meta.id, projectId: meta.projectId, thread: meta.title };
    for (const [key, entry] of this.open) {
      if (entry.kind === "verification" && this.open.has("review:" + entry.taskId)) continue;
      out.set(key, { ...entry, ...ref, blocked: 0 });
    }
    for (const { reason, since, seq } of this.waits.values()) {
      if (!("taskId" in reason)) continue;
      const id = reason.taskId;
      const kind = reason.kind === "verification" ? "verification" : "review";
      const key = kind + ":" + id;
      const existing = out.get(key) ?? out.get("interrupted:" + id) ?? out.get("failed:" + id) ?? out.get("review:" + id);
      if (!existing && reason.kind === "verification") {
        const brief = this.tasks.get(id);
        out.set(key, { ...ref, key, kind, taskId: id, taskNumber: brief?.number, title: brief?.title ?? "前置任务 " + id, who: brief?.who,
          detail: "等待在原项目完成测试", blocked: 0, seq: brief?.seq ?? seq, since });
      }
      const target = existing ?? out.get(key);
      if (target) {
        target.blocked++;
        target.waitReason = reason;
      }
    }
    if (((meta.status === "failed" && !out.size) || (meta.status === "interrupted" && ![...out.values()].some(a => a.kind === "interrupted"))) &&
        (this.lastExit !== this.resolvedRun || !this.lastSeq))
      out.set("run", { ...ref, key: "run:" + this.lastExit, kind: meta.status, title: meta.title,
        detail: meta.status === "failed" ? "组长执行失败" : "上次对话意外退出，需核对当前工作区", since: meta.endedAt ?? meta.startedAt,
        seq: this.lastExit, blocked: 0 });
    return [...out.values()];
  }
}
