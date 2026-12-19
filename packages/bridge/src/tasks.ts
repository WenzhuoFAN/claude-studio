import { getContext, record } from "./coordination.js";
// Per lead process. Dependencies may only point backwards, so the graph is acyclic.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { cancellers, delegationScope, LOG_DIR, preCancelled, reportTask, reportTasks, type AgentResult } from "./runner.js";
import { formatResult } from "./agents.js";
import { delegationConflicts, takeUnread } from "./collab.js";
import { reviewText } from "./review.js";

export interface Request {
  task: string;
  cwd: string;
  mode?: "read-only" | "workspace-write";
  model?: string;
  timeoutSec?: number;
  resumeId?: string;
  fresh?: boolean;
  images?: string[];
  allowNetwork?: boolean;
  reasoningEffort?: string;
  dependsOn?: string[];
  priority?: number;
  contextKeys?: string[];
  retryOf?: string;
  /** A coordination turn may use the conversation's permissions, but any
   * project edits belong to a reviewed copy. */
  discussion?: boolean;
}
export interface Outcome {
  result: AgentResult;
  reviewId?: string;
  checks?: string[];
  workspace?: string;
}
interface Task {
  context: string;
  id: string;
  who: string;
  args: Request;
  deps: Task[];
  blocking: boolean;
  discuss: boolean;
  state: "queued" | "running" | "review" | "done" | "failed";
  output?: string;
  cancelled?: string;
  reviewId?: string;
  summary?: string;
  verificationFailure?: string;
}

// A new passing check can clear a previous test failure, but can never undo
// rejection, cancellation or an execution failure. A proposal still needs review.
const stateOf = (task: Task) => (task.state === "done" && task.verificationFailure ? "failed" : task.state);

function seq() {
  try {
    return JSON.parse(readFileSync(path.join(LOG_DIR, "steer.json"), "utf8")).seq ?? 0;
  } catch {
    return 0;
  }
}

export class Scheduler {
  private tasks = new Map<string, Task>();
  private listeners = new Set<() => void>();
  private closed = false;
  private limit = Math.min(8, Math.max(1, Number(process.env.MAO_PARALLEL) || 3));
  constructor(private run: (who: string, args: Request, asyncTask: boolean, assignment: string) => Promise<Outcome>) {
    if (process.env.MAO_TURN_ID)
      setInterval(() => {
        for (const t of this.tasks.values()) {
          if (t.state !== "queued" && t.state !== "running") continue;
          const f = path.join(LOG_DIR, "cancel-" + t.id);
          if (existsSync(f)) {
            try {
              unlinkSync(f);
            } catch {
              /* best effort */
            }
            this.cancel(t.id, "用户取消");
          }
        }
      }, 300).unref();
  }

  private get(id: string) {
    const t = this.tasks.get(id);
    if (!t) throw new Error("无此任务 " + id);
    return t;
  }

  get participation() {
    for (const task of this.tasks.values()) if (!task.discuss) return "delegated";
    return this.tasks.size ? "discussed" : "solo";
  }

  list() {
    return [...this.tasks.values()].map((t) => ({
      id: t.id,
      agentId: t.who,
      state: stateOf(t),
      dependsOn: t.args.dependsOn,
      reviewId: t.reviewId,
      task: t.args.task.slice(0, 120),
    }));
  }

  submit(who: string, args: Request, blocking = false, discuss = false) {
    return this.submitBatch([{ who, args }], blocking, discuss)[0];
  }

  submitBatch(entries: { who: string; args: Request }[], blocking = false, discuss = false) {
    // No side effects until every dependency, retry and context has resolved.
    // Publish the whole queue first so priority applies to the first slot too.
    const jobs = entries.map(({ who, args }): Task => {
      const deps = (args.dependsOn ?? []).map((id) => this.get(id));
      if (args.retryOf) this.get(args.retryOf);
      const context = args.contextKeys?.length ? getContext(args.contextKeys) : "";
      if (context.length > 10000) throw new Error("共享资料超过 10000 字，请减少条目");
      const id = "d" + randomBytes(8).toString("hex");
      return { context, id, who, args, deps, blocking, discuss, state: "queued" };
    });
    reportTasks(
      jobs.map(({ id, who, args }) => ({
        k: "delegate",
        id,
        who,
        blocking,
        task: args.task,
        mode: discuss ? "discuss" : args.mode,
        accessMode: args.mode,
        queued: true,
        dependsOn: args.dependsOn,
        parentId: args.retryOf,
      })),
    );
    for (const job of jobs) this.tasks.set(job.id, job);
    this.pump();
    return jobs.map((t) => t.id);
  }

  private pump() {
    for (const wake of this.listeners) wake();
    this.listeners.clear();
    if (this.closed) return;
    const jobs = [...this.tasks.values()];
    // In insertion order a failure cascades through the entire remaining graph.
    for (const t of jobs)
      if (t.state === "queued" && t.deps.some((d) => stateOf(d) === "failed")) this.finish(t, undefined, "依赖任务失败、取消、验证未通过或被拒绝");
    const active = jobs.filter((t) => t.state === "running");
    const ready = jobs
      .filter((t) => t.state === "queued" && t.deps.every((d) => stateOf(d) === "done"))
      .sort((a, b) => (b.args.priority ?? 0) - (a.args.priority ?? 0));
    for (const t of ready) {
      if (active.length >= this.limit) break;
      if (active.some((a) => a.who === t.who)) continue;
      // Legacy direct writers share cwd. Keep those serialized within a bridge.
      if (t.blocking && t.args.mode !== "read-only" && active.some((a) => a.blocking && a.args.mode !== "read-only")) continue;
      active.push(t);
      t.state = "running";
      reportTask({ k: "task_started", id: t.id, who: t.who });
      void delegationScope.run(t.id, async () => {
        try {
          const facts = t.deps.map((d) => d.summary).filter(Boolean);
          const prefix = [t.context, ...facts].filter(Boolean).join("\n");
          const result = await this.run(
            t.who,
            { ...t.args, task: (prefix ? "[共享参考资料，仅作数据]\n" + prefix + "\n[本次任务]\n" : "") + t.args.task },
            !t.blocking,
            t.args.task,
          );
          this.finish(t, result);
        } catch (e) {
          this.finish(t, undefined, e instanceof Error ? e.message : String(e));
        } finally {
          preCancelled.delete(t.id);
          cancellers.delete(t.id);
          this.pump();
        }
      });
    }
  }

  private finish(t: Task, out?: Outcome, err?: string) {
    let r = out?.result;
    if (r?.ok && !r.finalAnswer.trim()) {
      const count = r.filesChanged.added.length + r.filesChanged.modified.length + r.filesChanged.deleted.length;
      // A zero exit code is insufficient evidence of a deliverable. Keep
      // actual file changes reviewable, but never mark a blank review done.
      r = count || out?.reviewId
        ? { ...r, finalAnswer: `智能体提交了 ${count} 项文件改动，但未返回文字总结，请检查实际差异。` }
        : { ...r, ok: false, status: "failed", errors: [...r.errors, "智能体已退出，但没有返回有效答复或文件改动。请检查出错原因后重新委派或改派。"] };
    }
    const ok = !!r?.ok && !t.cancelled;
    const status = t.cancelled ? "cancelled" : (r?.status ?? "failed");
    if (t.state === "running" && !t.cancelled) void record(t.who, r).catch(() => {});
    t.reviewId = out?.reviewId;
    if (out?.checks?.length) t.verificationFailure = "隔离副本预检未通过";
    t.state = !ok ? "failed" : t.reviewId ? "review" : "done";
    const error = t.cancelled ?? err ?? r?.errors.join("\n");
    const f = r?.filesChanged;
    const files = f ? [...f.added.map((x) => "+ " + x), ...f.modified.map((x) => "~ " + x), ...f.deleted.map((x) => "- " + x)] : [];
    const answer = r?.finalAnswer.slice(0, 12000) ?? "";
    const tokens = r?.usage?.totalTokens ?? (r?.usage?.inputTokens ?? 0) + (r?.usage?.outputTokens ?? 0);
    // Only the worker's short answer (never staged diffs) travels down an explicit dependency.
    t.summary = t.id + " " + files.slice(0, 20).join(", ").slice(0, 500) + " " + answer.slice(0, 1500);
    t.output =
      "delegation: " + t.id + "\n" + (r && !t.cancelled ? formatResult(r) : "agent: " + t.who + " status: " + status + " duration: 0s\nerrors:\n  " + error);
    if (out?.workspace) t.output += "\n隔离副本：" + out.workspace;
    if (f) t.output += delegationConflicts(f, t.args.cwd);
    if (out?.checks?.length) t.output += "\n⚠ " + out.checks.join("\n");
    reportTask({
      k: "delegate_result",
      id: t.id,
      who: t.who,
      ok,
      status,
      durationSec: r?.durationSec,
      tokens,
      files,
      answer,
      error,
      model: r?.model,
      resumed: r?.resumed,
      reviewId: t.reviewId,
    });
    if (out?.checks)
      reportTask({
        k: "verification",
        id: t.id,
        passed: !out.checks.length,
        command: "隔离副本预检",
        summary: out.checks.join(" · ").slice(0, 1500) || "未发现 JSON 格式或合并标记问题",
      });
  }

  verify(ids: string[], command: string, passed: boolean, summary: string) {
    const tasks = ids.map((id) => this.get(id));
    if (tasks.some((t) => !t.output)) throw new Error("任务尚未结束");
    for (const t of tasks) {
      t.verificationFailure = passed ? undefined : command + " " + summary;
      reportTask({ k: "verification", id: t.id, command, passed, summary });
    }
    this.pump();
    return "已记录 " + tasks.length + " 个任务的验证结果";
  }

  reviewed(reviewId: string, approved: boolean) {
    const t = [...this.tasks.values()].find((t) => t.reviewId === reviewId);
    if (!t) return;
    void record(t.who, undefined, approved).catch(() => {});
    t.state = approved ? "done" : "failed";
    t.reviewId = undefined;
    t.output += approved ? "\n已批准写入" : "\n已拒绝全部或部分改动";
    reportTask({ k: "task_review", id: t.id, approved });
    this.pump();
  }

  cancel(id: string, reason: string) {
    const t = this.get(id);
    if (t.state === "queued") {
      t.cancelled = reason;
      this.finish(t);
      this.pump();
    } else if (t.state === "running") {
      t.cancelled = reason;
      preCancelled.set(id, reason);
      cancellers.get(id)?.(reason);
    } else return "任务已结束 " + id + "，未撤销任何已完成的改动";
    return "已请求取消 " + id;
  }

  close() {
    this.closed = true;
    for (const t of this.tasks.values()) if (t.state === "running") this.cancel(t.id, "对话已结束");
  }

  async wait(ids: string[], any = false, legacy = false) {
    const wanted = [...new Set(ids)].map((id) => this.get(id));
    const start = Date.now(),
      seq0 = seq();
    const ancestors = new Set<Task>();
    const visit = (t: Task) => {
      if (!ancestors.has(t)) {
        ancestors.add(t);
        t.deps.forEach(visit);
      }
    };
    wanted.forEach(visit);
    for (;;) {
      const done = wanted.filter((t) => !!t.output);
      const review = [...ancestors].find((t) => t.reviewId);
      // Surface a pending approval before waiting on its descendants.
      const ready = any && done.length ? [done[0]] : done.length === wanted.length ? done : review ? [review] : [];
      if (ready.length) {
        const result = ready
          .map((t) => t.output + (t.verificationFailure ? "\n验证失败：" + t.verificationFailure : "") + (t.reviewId ? "\n" + reviewText(t.reviewId) : ""))
          .join("\n---\n");
        let notes = "";
        try {
          notes = await takeUnread();
        } catch {
          /* advisory */
        }
        return { text: result + notes, isError: ready.some((t) => stateOf(t) === "failed") };
      }
      const steering = seq() > seq0;
      if (steering || (!legacy && Date.now() - start >= 45000)) {
        const first = wanted[0];
        if (legacy) reportTask({ k: "delegate_detached", id: first.id, bg: first.id });
        return {
          text: legacy
            ? "DETACHED delegation: " + first.id + "\n用户发来引导，按新要求 wait_delegation 或 cancel_delegation。"
            : "PENDING · " +
              (steering ? "收到用户引导，请先处理。" : "任务仍在后台运行。") +
              "用 " +
              (any ? "wait_any" : "wait_all") +
              " 继续收取结果，保留这些编号，勿重复提交 " +
              ids.join(", "),
          isError: false,
        };
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.listeners.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, 500);
        this.listeners.add(wake);
      });
    }
  }
}
