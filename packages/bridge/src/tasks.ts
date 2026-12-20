import { boundedText } from "./toolHistory.js";
import { usageFields } from "./usage.js";
import { conflict, reserve, writeTargets } from "./capacity.js";
import type { Candidate, Observation, TaskKind } from "./outcomes.js";
import { taskKind } from "./ranking.js";
import { getContext, record, observe } from "./coordination.js";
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
  requireVerified?: boolean;
  priority?: number;
  kind?: TaskKind;
  writePaths?: string[];
  /** Internal, already validated by the submitting tool. Not in the public schema. */
  candidates?: string[];
  profile?: Candidate;
  /** Frozen only at execution, never treated as a user-specified model pin. */
  apiRoute?: { baseUrl: string; model: string; effort?: string };
  legacyChoice?: string;
  selection?: string;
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
  verified?: boolean;
  collected?: boolean;
  failure?: string;
  retryRoot?: string;
  queuedAt: number;
  startedAt?: number;
  rerouted?: boolean;
  blockedUntil?: number;
  desktop: boolean;
  writes: string[];
  releaseWrites?: () => Promise<void>;
}

// A new passing check can clear a previous test failure, but can never undo
// rejection, cancellation or an execution failure. A proposal still needs review.
const awaitingWrite = (prior: Task, next: Task) => !!prior.reviewId && conflict({ desktop: false, writes: prior.writes }, next);
const needsCheck = (task: Task) => task.state === "done" && !task.verified && !task.verificationFailure;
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
  private capacityDir = process.env.MAO_CAPACITY_DIR;
  private retryTimer?: NodeJS.Timeout;
  private cancelTimer?: NodeJS.Timeout;
  constructor(
    private run: (who: string, args: Request, asyncTask: boolean, assignment: string) => Promise<Outcome>,
    private prepare?: (who: string, args: Request, busy: string[]) => Promise<string>,
  ) {
    if (process.env.MAO_TURN_ID)
      this.cancelTimer = setInterval(() => {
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
      collected: !!t.collected,
      ...(t.args.requireVerified ? { waitingVerification: t.deps.filter(needsCheck).map((d) => d.id) } : {}),
      task: t.args.task.slice(0, 120),
    }));
  }

  submit(who: string, args: Request, blocking = false, discuss = false) {
    return this.submitBatch([{ who, args }], blocking, discuss)[0];
  }

  submitBatch(entries: { who: string; args: Request }[], blocking = false, discuss = false) {
    // No side effects until every dependency, retry and context has resolved.
    // Publish the whole queue first so priority applies to the first slot too.
    const reserved = new Set<string>();
    const jobs = entries.map(({ who, args }): Task => {
      const deps = (args.dependsOn ?? []).map((id) => this.get(id));
      let retryRoot: string | undefined;
      if (args.retryOf) {
        const parent = this.get(args.retryOf);
        retryRoot = parent.retryRoot ?? parent.id;
        const chain = [...this.tasks.values()].filter((t) => (t.retryRoot ?? t.id) === retryRoot);
        if (reserved.has(retryRoot) || chain.some((t) => !t.output || t.reviewId))
          throw new Error("该任务仍在运行、待审或已安排返工。请收取结果并完成审查后再重试。");
        reserved.add(retryRoot);
      }
      if (args.requireVerified && !deps.length) throw new Error("requireVerified 需要 dependsOn 指明待验证的前置任务");
      const context = args.contextKeys?.length ? getContext(args.contextKeys) : "";
      if (context.length > 10000) throw new Error("共享资料超过 10000 字，请减少条目");
      const id = "d" + randomBytes(8).toString("hex");
      return {
        context,
        id,
        who,
        args,
        deps,
        blocking,
        discuss,
        retryRoot,
        state: "queued",
        queuedAt: Date.now(),
        desktop: taskKind(args) === "desktop",
        writes: args.mode === "read-only" ? [] : writeTargets(args.cwd, args.writePaths),
      };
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
        expectsReceipt: true,
        selection: args.selection,
        dependsOn: args.dependsOn,
        parentId: args.retryOf,
      })),
    );
    for (const job of jobs) this.tasks.set(job.id, job);
    this.pump();
    return jobs.map((t) => t.id);
  }

  private scheduleRetry() {
    if (!this.retryTimer)
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        this.pump();
      }, 275);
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
      .filter((t) => t.state === "queued" && t.deps.every((d) => stateOf(d) === "done" && (!t.args.requireVerified || d.verified)))
      .sort((a, b) => (b.args.priority ?? 0) - (a.args.priority ?? 0));
    for (const t of ready) {
      if (active.length >= this.limit) break;
      if (t.blockedUntil && t.blockedUntil > Date.now()) {
        this.scheduleRetry();
        continue;
      }
      if (active.some((a) => a.who === t.who || conflict(a, t)) || jobs.some((a) => awaitingWrite(a, t))) continue;
      // Legacy direct writers share cwd. Keep those serialized within a bridge.
      if (t.blocking && t.args.mode !== "read-only" && active.some((a) => a.blocking && a.args.mode !== "read-only")) continue;
      active.push(t);
      t.state = "running";
      void delegationScope.run(t.id, async () => {
        let lease: Awaited<ReturnType<typeof reserve>>;
        try {
          if (this.prepare) {
            const busy = jobs.filter((a) => a !== t && a.state === "running").map((a) => a.who);
            const who = await this.prepare(t.who, t.args, busy);
            if (t.cancelled || this.closed) return this.finish(t, undefined, "已取消");
            if (who !== t.who) {
              if (!t.args.candidates?.includes(who) || t.args.model || t.blocking) throw new Error("不能改派指定成员或指定模型");
              t.rerouted = true;
              t.who = who;
              if ([...this.tasks.values()].some((a) => a !== t && a.who === who && a.state === "running")) {
                t.state = "queued";
                return;
              }
            }
          }
          if (this.capacityDir) {
            lease = await reserve(this.capacityDir, { id: t.id, who: t.who, limit: this.limit, desktop: t.desktop, writes: t.writes });
            if (t.cancelled || this.closed) return this.finish(t, undefined, "已取消");
            if (!lease) {
              t.state = "queued";
              t.blockedUntil = Date.now() + 250;
              this.scheduleRetry();
              return;
            }
          }
          // A failed verification or cancelled dependency may have arrived during the preflight.
          if (t.deps.some((d) => stateOf(d) !== "done" || (t.args.requireVerified && !d.verified))) {
            t.state = "queued";
            return;
          }
          t.startedAt = Date.now();
          reportTask({ k: "task_started", id: t.id, who: t.who, selection: t.args.selection });
          const facts = t.deps.map((d) => d.summary).filter(Boolean);
          const prefix = [t.context, ...facts].filter(Boolean).join("\n");
          const result = await this.run(
            t.who,
            { ...t.args, task: (prefix ? "[共享参考资料，仅作数据]\n" + prefix + "\n[本次任务]\n" : "") + t.args.task },
            !t.blocking,
            t.args.task,
          );
          if (lease && result.reviewId && t.writes.length && !this.closed) {
            await lease.holdWrites();
            if (!this.closed) {
              t.releaseWrites = lease.release;
              lease = undefined;
            }
          }
          this.finish(t, result);
        } catch (e) {
          this.finish(t, undefined, e instanceof Error ? e.message : String(e));
        } finally {
          if (lease) await lease.release().catch(() => {});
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
      r =
        count || out?.reviewId
          ? { ...r, finalAnswer: `智能体提交了 ${count} 项文件改动，但未返回文字总结，请检查实际差异。` }
          : {
              ...r,
              ok: false,
              status: "failed",
              errors: [...r.errors, "智能体已退出，但没有返回有效答复或文件改动。请检查出错原因后重新委派或改派。"],
            };
    }
    const ok = !!r?.ok && !t.cancelled;
    const status = t.cancelled ? "cancelled" : (r?.status ?? "failed");
    const reason: Observation["reason"] = t.cancelled
      ? "cancelled"
      : t.state === "queued"
        ? "dependency"
        : !t.startedAt ||
            r?.status === "auth_required" ||
            /quota (exceeded|exhausted)|usage limit|额度用尽|余额不足|HTTP 429/i.test(r?.errors.join(" ") ?? "")
          ? "availability"
          : !r || r.status === "spawn_error"
            ? "environment"
            : !ok
              ? "execution"
              : undefined;
    void record(t.who, r, undefined, reason === "cancelled" ? "cancelled" : reason && reason !== "execution" ? "blocked" : undefined).catch(() => {});
    const counts = usageFields(r?.usage);
    const sample = t.args.profile ?? { who: t.who, kind: taskKind(t.args), adapter: "legacy", model: r?.model ?? "" };
    void observe(t.id, {
      ...sample,
      who: t.who,
      seconds: r?.durationSec,
      waitSeconds: ((t.startedAt ?? Date.now()) - t.queuedAt) / 1000,
      ok,
      reason,
      tokens: counts.tokens,
      cached: counts.cachedTokens,
      partial: !!counts.missingUsage,
      retryOf: t.args.retryOf,
      candidates: t.args.candidates?.length ?? 1,
      legacyChoice: t.args.legacyChoice,
      rerouted: t.rerouted,
      ...(out?.checks?.length ? { firstFailed: true } : {}),
    }).catch(() => {});
    t.reviewId = out?.reviewId;
    if (out?.checks?.length) t.verificationFailure = "隔离副本预检未通过";
    t.state = !ok ? "failed" : t.reviewId ? "review" : "done";
    const error = t.cancelled ?? err ?? r?.errors.join("\n");
    const f = r?.filesChanged;
    const files = f ? [...f.added.map((x) => "+ " + x), ...f.modified.map((x) => "~ " + x), ...f.deleted.map((x) => "- " + x)] : [];
    const answer = boundedText(r?.finalAnswer ?? "", 12000);
    t.failure = ok ? undefined : boundedText(error || status, 240);
    // Only the worker's short answer (never staged diffs) travels down an explicit dependency.
    t.summary = t.id + " " + files.slice(0, 20).join(", ").slice(0, 500) + " " + boundedText(answer, 1500);
    t.output =
      "delegation: " +
      t.id +
      "\n" +
      (r && !t.cancelled ? formatResult(r, true) : "agent: " + t.who + " status: " + status + " duration: " + (r?.durationSec ?? 0) + "s\nerrors:\n  " + error);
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
      ...(r ? usageFields(r.usage) : {}),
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
      void observe(t.id, { verified: passed }).catch(() => {});
      void record(t.who, undefined, undefined, passed ? "verified" : "verificationFailed").catch(() => {});
      t.verified = passed;
      t.verificationFailure = passed ? undefined : command + " " + summary;
      reportTask({ k: "verification", id: t.id, command, passed, summary });
    }
    this.pump();
    return "已记录 " + tasks.length + " 个任务的验证结果";
  }

  reviewed(reviewId: string, approved: boolean) {
    const t = [...this.tasks.values()].find((t) => t.reviewId === reviewId);
    if (!t) return;
    void observe(t.id, { approved }).catch(() => {});
    void record(t.who, undefined, approved).catch(() => {});
    t.state = approved ? "done" : "failed";
    t.reviewId = undefined;
    void t.releaseWrites?.().catch(() => {});
    t.releaseWrites = undefined;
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

  /** An explicit cancellation by the lead is also a request for that
   * attempt's terminal status. UI/shutdown cancellation still needs a wait.
   * Never collect a result which beat the cancellation or silently approve it. */
  async cancelForLead(id: string, reason: string) {
    const t = this.get(id);
    const active = t.state === "queued" || t.state === "running";
    const message = this.cancel(id, reason);
    if (!active) return message + (t.collected ? "" : "，请用 wait_all 收取已有结果。");
    const result = await this.wait([id], false, false, 3_000);
    if (!t.collected) return "PENDING · " + message + "，尚未确认停止，请用 wait_all 收取 " + id + " 后再重派。";
    return result.text;
  }

  close() {
    this.closed = true;
    clearInterval(this.cancelTimer);
    clearTimeout(this.retryTimer);
    for (const t of this.tasks.values()) {
      if (t.state === "running" || t.state === "queued") this.cancel(t.id, "对话已结束");
      void t.releaseWrites?.().catch(() => {});
      t.releaseWrites = undefined;
    }
  }

  private details(t: Task) {
    return t.output + (t.verificationFailure ? "\n验证失败：" + t.verificationFailure : "") + (t.reviewId ? "\n" + reviewText(t.reviewId) : "");
  }

  page(id: string, offset = 0) {
    const t = this.get(id);
    if (!t.output || !t.collected) throw new Error("请先用 wait_all 收取任务结果");
    const body = this.details(t);
    return body.slice(offset, offset + 8000) + (offset + 8000 < body.length ? "\n下一页 offset=" + (offset + 8000) : "");
  }

  async wait(ids: string[], any = false, legacy = false, maxWaitMs = Math.max(1, Number(process.env.MAO_WAIT_SEC) || 45) * 1000) {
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
      const review =
        [...ancestors].find((t) => t.reviewId) ??
        [...this.tasks.values()].find((r) => [...ancestors].some((t) => t.state === "queued" && awaitingWrite(r, t)));
      const verify = [...ancestors].find((t) => t.state === "queued" && t.args.requireVerified && t.deps.some(needsCheck));
      const prerequisite = verify?.deps.find(needsCheck);
      // A blocker may be an ancestor outside the requested list. Do not consume
      // unrelated results when the caller explicitly asked for wait_any.
      const blocker = review ?? prerequisite;
      const ready = any && done.length ? [done[0]] : done.length === wanted.length ? done : blocker ? [...new Set([...done, blocker])] : [];
      if (ready.length) {
        const outstanding = wanted.filter((t) => !t.output).map((t) => t.id);
        const header = [
          ...ready.map((t) => [t.id, t.who, stateOf(t), t.reviewId ? "审查编号 " + t.reviewId : "", t.failure ?? ""].filter(Boolean).join(" ")),
          outstanding.length ? "未完成编号 " + outstanding.join(", ") : "",
          prerequisite && !review ? "请在实际验证后调用 record_verification，前置编号 " + prerequisite.id : "",
        ]
          .filter(Boolean)
          .join("\n");
        const budget = Math.floor((27000 - header.length) / ready.length);
        const result = ready.map((t) => boundedText(this.details(t), budget, "\n…（已截断，用 read_task_result 按编号分页查看）…\n")).join("\n---\n");
        let notes = "";
        try {
          notes = await takeUnread();
        } catch {
          /* advisory */
        }
        const unread = ready.filter((t) => !t.collected);
        if (unread.length) reportTasks(unread.map((t) => ({ k: "task_collected", id: t.id })));
        for (const t of unread) {
          t.collected = true;
          void observe(t.id, { collected: true }).catch(() => {});
        }
        return { text: header + "\n" + result + boundedText(notes, 2000), isError: ready.some((t) => stateOf(t) === "failed") };
      }
      const steering = seq() > seq0;
      if (steering || (!legacy && Date.now() - start >= maxWaitMs)) {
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
