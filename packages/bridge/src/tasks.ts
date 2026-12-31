import { extractFailure, repairPrompt, reworkLimit, type Rework } from "./rework.js";
import { boundedText } from "./toolHistory.js";
import { StallWatch } from "./stall.js";
import { resultFields, usageFields } from "./usage.js";
import { conflict, intentKey, lockScope, mergeConflicts, reserve, writeTargets } from "./capacity.js";
import { DispatchStore, type DiskBinding, type Lease, type StoredTask } from "./dispatchStore.js";
import type { Candidate, Observation, TaskKind } from "./outcomes.js";
import { deliveryKind, taskKind } from "./ranking.js";
import { getContext, record, observe } from "./coordination.js";
// Per lead process. Dependencies may only point backwards, so the graph is acyclic.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { cancellers, delegationScope, repairScope, LOG_DIR, preCancelled, reportTask, reportTasks, type AgentResult } from "./runner.js";
import { formatResult } from "./agents.js";
import { delegationConflicts, takeUnread } from "./collab.js";
import { reviewNotice, reviewText, trackReview } from "./review.js";
import { summarizeReview, type DuplicateConflict, type FileReview, type VerificationRecord, type WaitReason } from "./delivery.js";
import { captureInputs, changedPaths, matches, type InputSnapshot } from "./verification.js";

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
  /** Watchdog input only. Model and effort overrides keep their usual precedence. */
  effectiveEffort?: string;
  dependsOn?: string[];
  requireVerified?: boolean;
  priority?: number;
  kind?: TaskKind;
  category?: Candidate["category"];
  writePaths?: string[];
  /** Internal, already validated by the submitting tool. Not in the public schema. */
  candidates?: string[];
  profile?: Candidate;
  /** Frozen only at execution, never treated as a user-specified model pin. */
  apiRoute?: { baseUrl: string; model: string };
  legacyChoice?: string;
  selection?: string;
  contextKeys?: string[];
  retryOf?: string;
  maxAutoRework?: number;
  /** A coordination turn may use the conversation's permissions, but any
   * project edits belong to a reviewed copy. */
  discussion?: boolean;
  /** Original topic before the internal consultation instructions. */
  discussionTopic?: string;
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
  revision: number;
  inputs: string[];
  delivered?: boolean;
  fileReviews?: FileReview[];
  verification?: VerificationRecord;
  proof?: InputSnapshot;
  checking?: { token: string; snapshot: InputSnapshot };
  waitReason?: WaitReason;
  collected?: boolean;
  failure?: string;
  retryRoot?: string;
  successor?: Task;
  rework?: Rework;
  queuedAt: number;
  startedAt?: number;
  rerouted?: boolean;
  retry?: { at: number; reason: WaitReason };
  desktop: boolean;
  writes: string[];
  lease?: Lease;
  conflict?: DuplicateConflict;
  binding?: DiskBinding;
  restored?: DiskBinding;
  intent?: string;
  targets: string[];
}

// A new passing check can clear a previous test failure, but can never undo
// rejection, cancellation or an execution failure. A proposal still needs review.
const awaitingWrite = (prior: Task, next: Task) => !!prior.reviewId && conflict({ desktop: false, writes: prior.writes }, next);
const latest = (t: Task): Task => t.successor ? latest(t.successor) : t;
const held = (t: Task) => t.rework?.state === "held";
const awaitingRepairCheck = (t: Task) =>
  !!t.rework && !t.successor && !held(t) && t.state === "done" && !t.proof;
const requiresProof = (t: Task, dep: Task) => !!t.args.requireVerified || !!dep.rework;
const needsCheck = (task: Task) => held(task) || (task.state === "done" && !task.proof && !task.verificationFailure);
const stateOf = (task: Task) => held(task) ? "held" : (task.state === "done" && task.verificationFailure ? "failed" : task.state);

// This is the admission decision. Both list_tasks and the panel get exactly
// the reason that stopped the job, including blockers outside its dependsOn.
function blocked(t: Task, jobs: Task[], active: Task[], limit: number): WaitReason | undefined {
  const approval = t.deps.find((d) => d.reviewId) ?? jobs.find((a) => awaitingWrite(a, t));
  if (approval) return { kind: "approval", taskId: approval.id };
  const test = t.deps.find(d => requiresProof(t, d) && needsCheck(d));
  if (test) return { kind: "verification", taskId: test.id };
  const dep = t.deps.find((d) => stateOf(d) !== "done");
  if (dep) return { kind: "dependency", taskId: dep.id };
  if (t.retry && t.retry.at > Date.now()) return t.retry.reason;
  if (active.some((a) => a.who === t.who)) return { kind: "member", agentId: t.who };
  if (t.desktop && active.some((a) => a.desktop)) return { kind: "desktop" };
  // Legacy direct writers share cwd even when they declare no output paths.
  const direct = t.blocking && t.args.mode !== "read-only";
  const writer = active.find((a) => conflict(a, t) || (direct && a.blocking && a.args.mode !== "read-only"));
  if (writer) return { kind: "files", taskId: writer.id };
  if (active.length >= limit) return { kind: "capacity" };
}

function seq() {
  try {
    return JSON.parse(readFileSync(path.join(LOG_DIR, "steer.json"), "utf8")).seq ?? 0;
  } catch {
    return 0;
  }
}

export class Scheduler {
  private tasks = new Map<string, Task>();
  private stalls = new StallWatch((id, reason) => {
    const t = this.tasks.get(id);
    if (!t || t.state !== "running" || t.cancelled || this.closed) return;
    if (!reason && t.waitReason && t.waitReason.kind !== "stalled") return;
    t.waitReason = reason;
    this.persist(t);
    reportTask(reason ? { k: "task_wait", id, waitReason: reason } : { k: "task_responsive", id });
  });
  private listeners = new Set<() => void>();
  private closed = false;
  private limit = Math.min(8, Math.max(1, Number(process.env.MAO_PARALLEL) || 3));
  private capacityDir = process.env.MAO_CAPACITY_DIR;
  private store = this.capacityDir ? new DispatchStore(this.capacityDir) : undefined;
  private readonly runId = process.env.MAO_CONVERSATION_ID || process.env.MAO_COMPUTER_RUN_ID || "";
  private readonly turn = process.env.MAO_TURN_ID || "";
  private readonly leader = process.env.MAO_LEAD || "claude";
  private readonly project = process.env.MAO_PROJECT_DIR;
  private disconnected = false;
  private retryTimer?: NodeJS.Timeout;
  private retryAt = Infinity;
  private cancelTimer?: NodeJS.Timeout;
  private verificationTimer?: NodeJS.Timeout;
  constructor(
    private run: (who: string, args: Request, asyncTask: boolean, assignment: string) => Promise<Outcome>,
    private prepare?: (who: string, args: Request, busy: string[], canWait: boolean) => Promise<string | Extract<WaitReason, { kind: "quota" }>>,
  ) {
    this.store?.reconcile();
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

  private bind(t: Task, paths: string[]): DiskBinding {
    try {
      const { root, revision, digests } = captureInputs(t.args.cwd, paths, t.revision);
      return { root, revision, paths, digests };
    } catch {
      // An incomplete baseline permits inspection only, never automatic replay.
      return { root: t.args.cwd, paths, revision: t.revision, digests: [], unavailable: true };
    }
  }

  private recordFor(t: Task): StoredTask {
    const checking = t.checking?.snapshot;
    const binding = checking
      ? { root: checking.root, revision: checking.revision, digests: checking.digests, paths: t.inputs }
      : (t.binding ??= this.bind(t, t.targets.map(lockScope)));
    return {
      id: t.id, pid: process.pid, runId: this.runId, turn: this.turn, leader: this.leader,
      project: this.project || t.args.cwd, cwd: t.args.cwd, task: t.args.task, who: t.who,
      mode: t.args.mode ?? "workspace-write", dependsOn: t.deps.map((d) => d.id), requireVerified: !!t.args.requireVerified,
      maxAutoRework: reworkLimit(t.args.maxAutoRework),
      writePaths: t.targets, revision: t.revision, intent: t.intent, queuedAt: t.queuedAt, startedAt: t.startedAt,
      state: checking ? "verifying" : t.state === "review" ? "review" : t.state === "running" && t.startedAt ? "running" : "queued",
      lease: t.lease, waitReason: t.waitReason, fileReviews: t.fileReviews, binding,
      checking: checking && { ...binding, token: t.checking!.token },
      // Only isolated, self-contained submissions are safe to replay. Anything
      // requiring a new decision, context or proof goes back to the lead.
      canRedispatch: !checking && !t.reviewId && !t.blocking && !t.discuss && !t.desktop && !t.deps.length &&
        !t.args.requireVerified && !t.args.contextKeys?.length && !t.args.images?.length && !t.args.allowNetwork &&
        !t.args.model && !t.args.resumeId && !t.args.retryOf && !binding.unavailable && !!binding.paths.length,
    };
  }

  private persist(t: Task) {
    if (!this.store) return;
    if (this.disconnected) {
      this.store.transaction(() => {
        const job = this.store!.get(t.id);
        if (job && job.state !== "interrupted") this.store!.interrupt(job, "组长连接意外中断，未自动重放任务");
      });
    } else if (!t.checking && (t.state === "done" || t.state === "failed")) {
      this.store.settle(t.id, stateOf(t) === "done");
    } else {
      this.store.save(this.recordFor(t));
    }
  }

  get participation() {
    for (const task of this.tasks.values()) if (!task.discuss) return "delegated";
    return this.tasks.size ? "discussed" : "solo";
  }

  list() {
    this.refreshProofs();
    return [...this.tasks.values()].map((t) => ({
      id: t.id,
      agentId: t.who,
      state: t.state === "running" && !t.startedAt ? "queued" : stateOf(t),
      dependsOn: t.deps.map(d => d.id),
      rework: t.rework,
      reviewId: t.reviewId,
      review: summarizeReview(t.fileReviews),
      fileReviews: t.fileReviews?.map((f) => ({ ...f })),
      revision: t.revision,
      verification: t.verification && { status: t.verification.status, revision: t.verification.revision, source: t.verification.source },
      waitReason: t.waitReason,
      conflict: t.conflict,
      collected: !!t.collected,
      ...(awaitingRepairCheck(t) ? { waitingVerification: [t.id] } : t.deps.some(d => requiresProof(t, d)) ? { waitingVerification: t.state === "queued" ? t.deps.filter(d => requiresProof(t, d) && needsCheck(d)).map(d => d.id) : [] } : {}),
      task: t.args.task.slice(0, 120),
    }));
  }

  submit(who: string, args: Request, blocking = false, discuss = false) {
    return this.submitBatch([{ who, args }], blocking, discuss)[0];
  }

  redispatch(id: string, validate: (who: string, args: Request) => void) {
    if (!this.store) throw new Error("没有可恢复的调度记录");
    const job = this.store.authorized(id, this.runId, this.turn);
    if (job.project !== this.project || (job.previous !== "queued" && job.previous !== "running") ||
      job.dependsOn.length || job.requireVerified || job.fileReviews?.length || job.checking || job.binding.unavailable)
      throw new Error("需由组长重新核对依赖、权限或审查记录");
    const args: Request = { task: job.task, maxAutoRework: reworkLimit(job.maxAutoRework), cwd: job.cwd, writePaths: job.writePaths, mode: job.mode, fresh: true, allowNetwork: false };
    validate(job.who, args);
    if (args.mode !== job.mode || !matches(job.binding, captureInputs(args.cwd, job.binding.paths, job.revision)))
      throw new Error("任务权限或 SHA-256 校验结果已变化，请重新核对");
    return this.submitBatch([{ who: job.who, args }], false, false, job)[0];
  }

  submitBatch(entries: { who: string; args: Request }[], blocking = false, discuss = false, recovered?: StoredTask,
    repair?: { previous: Task; binding: DiskBinding; rework: Rework }) {
    // No side effects until every dependency, retry and context has resolved.
    // Publish the whole queue first so priority applies to the first slot too.
    const reserved = new Set<string>();
    const jobs = entries.map(({ who, args }): Task => {
      const deps = (args.dependsOn ?? []).map((id) => latest(this.get(id)));
      let retryRoot: string | undefined;
      if (args.retryOf) {
        const parent = this.get(args.retryOf);
        retryRoot = parent.retryRoot ?? parent.id;
        const chain = [...this.tasks.values()].filter((t) => (t.retryRoot ?? t.id) === retryRoot);
        if (chain.some(held)) throw new Error("已挂起，请人工核对后重新验证，不能继续自动返工");
        if (!repair && chain.some(awaitingRepairCheck)) throw new Error("返工结果尚未验证，请先完成验证");
        if (reserved.has(retryRoot) || chain.some((t) => !t.output || t.reviewId))
          throw new Error("该任务仍在运行、待审或已安排返工。请收取结果并完成审查后再重试。");
        reserved.add(retryRoot);
      }
      if (args.requireVerified && !deps.length) throw new Error("requireVerified 需要 dependsOn 指明待验证的前置任务");
      // A repair belongs to the existing submission and retains its frozen context.
      const context = repair?.previous.context ?? (args.contextKeys?.length ? getContext(args.contextKeys) : "");
      if (context.length > 10000) throw new Error("共享资料超过 10000 字，请减少条目");
      const id = "d" + randomBytes(8).toString("hex");
      const targets = args.writePaths?.length ? args.writePaths : args.mode !== "read-only" && this.capacityDir ? ["."] : [];
      const intent = this.store && this.runId && !args.retryOf
        ? intentKey(this.project || args.cwd, args.cwd, args.task, args.mode ?? "workspace-write", targets,
          JSON.stringify([context, args.images ?? []]))
        : undefined;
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
        revision: 0,
        inputs: [],
        queuedAt: Date.now(),
        desktop: taskKind(args) === "desktop",
        targets, intent, restored: recovered?.binding ?? repair?.binding, rework: repair?.rework,
        writes: args.mode === "read-only" ? [] : writeTargets(args.cwd, targets),
      };
    });
    if (this.store) {
      const rows = jobs.map((job) => this.recordFor(job));
      this.store.transaction(() => {
        if (recovered) this.store!.consumeRedispatch(recovered.id, this.runId, this.turn);
        for (const row of rows) this.store!.save(row);
      });
    }
    reportTasks(
      jobs.map(({ id, who, args }) => ({
        k: "delegate",
        recoveryOf: recovered?.id,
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
        requireVerified: !!args.requireVerified,
        parentId: args.retryOf,
      })),
    );
    for (const job of jobs) this.tasks.set(job.id, job);
    if (repair) {
      const next = jobs[0];
      repair.previous.successor = next;
      for (const downstream of this.tasks.values()) {
        if (downstream.startedAt || downstream.output || !downstream.deps.includes(repair.previous)) continue;
        downstream.deps = downstream.deps.map(latest);
        this.persist(downstream);
      }
    } else this.pump();
    return jobs.map((t) => t.id);
  }

  private scheduleRetry(t: Task, reason: WaitReason, at: number) {
    t.state = "queued";
    t.retry = { at, reason };
    if (this.retryAt <= at) return;
    clearTimeout(this.retryTimer);
    this.retryAt = at;
    this.retryTimer = setTimeout(() => {
      this.retryAt = Infinity;
      this.pump();
    }, Math.max(1, at - Date.now()));
  }

  private waiting(t: Task, waitReason: WaitReason) {
    if (JSON.stringify(t.waitReason) === JSON.stringify(waitReason)) return;
    t.waitReason = waitReason;
    this.persist(t);
    reportTask({ k: "task_wait", id: t.id, waitReason });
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
    const queue = jobs
      .filter((t) => t.state === "queued")
      .sort((a, b) => (b.args.priority ?? 0) - (a.args.priority ?? 0));
    const preflight = !!(this.prepare || this.capacityDir);
    for (const t of queue) {
      if (t.state !== "queued") continue;
      // Find stale dependencies before querying the model or acquiring a lease.
      if (preflight) for (const d of t.deps) if (requiresProof(t, d)) this.refreshProof(d, false);
      const reason = blocked(t, jobs, active, this.limit);
      if (reason) {
        this.waiting(t, reason);
        // Held by its own timer: ask for the next one whatever the clock says by now. A timer can fire a moment early.
        if (t.retry && (reason === t.retry.reason || t.retry.at > Date.now())) this.scheduleRetry(t, t.retry.reason, t.retry.at);
        continue;
      }
      if (!t.retry && preflight) this.waiting(t, { kind: "preparing" });
      t.retry = undefined;
      active.push(t);
      t.state = "running";
      void delegationScope.run(t.id, async () => {
        try {
          if (this.prepare) {
            const busy = jobs.filter((a) => a !== t && a.state === "running").map((a) => a.who);
            const who = await this.prepare(t.who, t.args, busy, !t.blocking);
            if (t.cancelled || this.closed) return this.finish(t, undefined, "已取消");
            if (typeof who !== "string") return this.scheduleRetry(t, who, who.retryAt);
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
          if (this.store && this.capacityDir) {
            const lease: Lease = { id: t.id, pid: process.pid, who: t.who, limit: this.limit, desktop: t.desktop,
              writes: t.writes, runId: this.runId, leader: this.leader };
            const reservation = await reserve(this.store, this.capacityDir, this.recordFor(t), lease);
            if (t.cancelled || this.closed) return this.finish(t, undefined, "已取消");
            if (reservation.conflict) {
              t.conflict = reservation.conflict;
              const { leader, taskId, paths } = t.conflict.holder;
              t.cancelled = `已拦截重复派工，${leader} 的任务 ${taskId} ${t.conflict.completed ? "刚刚完成" : "正在处理"} ${paths.join("、")}，未调用模型`;
              return this.finish(t);
            }
            if (reservation.waitReason) return this.scheduleRetry(t, reservation.waitReason, Date.now() + 275);
            t.lease = lease;
          }
          // Check the bytes after every async preflight/lease and before invoking the worker.
          for (const d of t.deps) if (requiresProof(t, d)) this.refreshProof(d, true);
          if (t.deps.some((d) => stateOf(d) !== "done" || (requiresProof(t, d) && !d.proof))) {
            t.lease = undefined;
            t.state = "queued";
            this.persist(t);
            return;
          }
          if (t.restored && !matches(t.restored, captureInputs(t.args.cwd, t.restored.paths, t.restored.revision)))
            throw new Error("重新派发排队期间 SHA-256 已变化，未启动成员，请核对后重试");
          t.startedAt = Date.now();
          t.waitReason = undefined;
          if (this.store) t.binding = this.bind(t, t.targets.map(lockScope));
          this.persist(t);
          reportTask({ k: "task_started", id: t.id, who: t.who, selection: t.args.selection });
          this.stalls.start(t.id, t.who, t.args.reasoningEffort ||
            t.args.effectiveEffort || (t.who === "codex" ? process.env.MAO_CODEX_EFFORT : undefined));
          const facts = t.deps.map((d) => d.summary).filter(Boolean);
          const prefix = [t.context, ...facts].filter(Boolean).join("\n");
          const result = await repairScope.run(!!t.rework, () => this.run(
            t.who,
            { ...t.args, task: (prefix ? "[共享参考资料，仅作数据]\n" + prefix + "\n[本次任务]\n" : "") + (t.rework ? repairPrompt(t.rework) : "") + t.args.task },
            !t.blocking,
            t.args.task,
          ));
          this.finish(t, result);
        } catch (e) {
          this.finish(t, undefined, e instanceof Error ? e.message : String(e));
        } finally {
          preCancelled.delete(t.id);
          cancellers.delete(t.id);
          this.pump();
          if (this.closed) this.closeIdleStore();
        }
      });
    }
  }

  private finish(t: Task, out?: Outcome, err?: string) {
    this.stalls.stop(t.id);
    t.waitReason = undefined;
    t.retry = undefined;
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
      category: sample.category ?? deliveryKind(t.args),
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
    t.lease = t.lease && t.reviewId && t.writes.length && !this.closed ? { ...t.lease, review: true, desktop: false } : undefined;
    if (out?.checks?.length) t.verificationFailure = "隔离副本预检未通过";
    t.state = !ok ? "failed" : t.reviewId ? "review" : "done";
    const error = t.cancelled ?? err ?? r?.errors.join("\n");
    const f = r?.filesChanged;
    const files = f ? [...f.added.map((x) => "+ " + x), ...f.modified.map((x) => "~ " + x), ...f.deleted.map((x) => "- " + x)] : [];
    const changed = f ? [...f.added, ...f.modified, ...f.deleted] : [];
    if (t.reviewId) {
      t.fileReviews = trackReview(t.reviewId, (written, complete) => {
        if (written.length) this.written(t, written);
        if (this.store) {
          if (written.length) t.binding = this.bind(t, t.inputs);
          this.persist(t);
        }
        if (!complete) reportTask({ k: "task_review_progress", id: t.id, fileReviews: t.fileReviews });
      }, this.store && this.capacityDir ? paths => mergeConflicts(this.store!, this.capacityDir!, t.id, paths) : undefined);
      if (t.lease) {
        const actual = t.fileReviews?.map(f => f.path) ?? changed;
        t.writes = [...new Set([...t.writes, ...writeTargets(t.args.cwd, actual)])];
        t.lease.writes = t.writes;
      }
    } else if (ok) {
      this.written(t, changed);
    }
    // A declaration reserves space, but cannot by itself authorize another job.
    t.delivered = changed.length > 0;
    t.inputs = [...new Set([...(t.fileReviews?.map((file) => file.path) ?? changed), ...(t.args.writePaths ?? []).map(lockScope)])];
    if (this.store && t.reviewId) t.binding = this.bind(t, t.inputs);
    this.persist(t);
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
    const notice = t.reviewId && reviewNotice(t.reviewId);
    reportTask({
      k: "delegate_result",
      conflict: t.conflict,
      id: t.id,
      who: t.who,
      ok,
      status,
      durationSec: r?.durationSec,
      ...(r ? resultFields(r.usage) : {}),
      files,
      answer: notice ? notice + "\n\n" + answer : answer,
      error,
      model: r?.model,
      resumed: r?.resumed,
      reviewId: t.reviewId,
      fileReviews: t.fileReviews,
    });
    if (t.rework && !ok && !t.cancelled)
      this.reportRework(t, { ...t.rework, state: "held", reason: "修复任务未能执行或交付，请组长接手。" + (t.failure ?? "") });
    if (out?.checks)
      reportTask({
        k: "verification",
        source: "preflight",
        id: t.id,
        passed: !out.checks.length,
        command: "隔离副本预检",
        summary: out.checks.join(" · ").slice(0, 1500) || "未发现 JSON 格式或合并标记问题",
      });
  }

  private publishVerification(t: Task, check: VerificationRecord, proof?: InputSnapshot, affected?: Set<string>) {
    const wasVerified = !!t.proof;
    t.verification = check;
    t.proof = proof;
    const passed = check.status === "passed";
    if (passed) t.verificationFailure = undefined;
    if (check.status === "failed") t.verificationFailure = check.command + " " + check.summary;
    for (const file of t.fileReviews ?? []) {
      if (passed && file.status === "needs_reverify") file.status = "approved_written";
      if (check.status === "stale" && file.status === "approved_written" && (!affected || affected.has(file.path)))
        file.status = "needs_reverify";
    }
    // Stale is neither a successful sample nor evidence that the test failed.
    if (wasVerified && !passed) void record(t.who, undefined, undefined, "verificationStale").catch(() => {});
    void observe(t.id, { verified: check.status === "stale" ? undefined : passed, stale: check.status === "stale" }).catch(() => {});
    if (check.status === "failed" || (passed && !wasVerified))
      void record(t.who, undefined, undefined, passed ? "verified" : "verificationFailed").catch(() => {});
    reportTask({ k: "verification", id: t.id, ...check, passed, fileReviews: t.fileReviews });
    if (proof && t.inputs.length && !this.verificationTimer)
      this.verificationTimer = setInterval(() => this.refreshProofs(), 1500).unref();
  }

  private invalidate(t: Task, affected?: Set<string>) {
    if (!t.proof || !t.verification) return;
    t.revision++;
    this.publishVerification(t, { ...t.verification, status: "stale", summary: "文件已变化或无法核对，请重新验证" }, undefined, affected);
  }

  private written(t: Task, paths: string[]) {
    t.revision++;
    if (t.verification?.status === "stale")
      for (const f of t.fileReviews ?? []) if (f.status === "approved_written") f.status = "needs_reverify";
    if (!paths.length) return;
    // A known write also supersedes an older delivery with identical bytes.
    const writes = writeTargets(t.args.cwd, paths);
    for (const other of this.tasks.values()) {
      if (other === t || (!other.proof && !other.checking)) continue;
      if (!conflict({ desktop: false, writes }, { desktop: false, writes: writeTargets(other.args.cwd, other.inputs) })) continue;
      if (other.proof) {
        const affected = other.fileReviews?.filter((f) =>
          conflict({ desktop: false, writes }, { desktop: false, writes: writeTargets(other.args.cwd, [f.path]) }));
        this.invalidate(other, affected && new Set(affected.map((f) => f.path)));
      } else other.revision++;
    }
  }

  private snapshot(t: Task, fresh = true) {
    const now = captureInputs(t.args.cwd, t.inputs, t.revision, fresh ? undefined : t.proof);
    if (t.proof && !matches(t.proof, now)) {
      this.invalidate(t, changedPaths(t.proof, now));
      now.revision = t.revision;
    }
    return now;
  }

  private refreshProof(t: Task, fresh: boolean) {
    if (!t.proof || !t.inputs.length) return;
    try {
      const now = this.snapshot(t, fresh);
      if (t.proof) t.proof = now;
    } catch {
      // A moved, unreadable or unsafe path can never authorize a dependent.
      this.invalidate(t);
    }
    return !t.proof;
  }

  private refreshProofs() {
    if (this.closed) return;
    let changed = false;
    for (const t of this.tasks.values()) if (this.refreshProof(t, false)) changed = true;
    if (changed) this.pump();
  }


  private reportRework(t: Task, rework: Rework) {
    t.rework = rework;
    reportTask({ k: "rework", id: t.id, who: t.who, rework });
    return "自动返工 " + rework.attempt + "/" + rework.max + " · " + t.id +
      (rework.state === "held" ? " 已挂起，请人工核对，禁止继续自动重试。" + rework.reason :
       rework.state === "passed" ? " 已通过" :
       " 已排队。用 wait_all 收取此编号，审查合并后重新 begin_verification，实际测试并记录新编号的结果。不要重复提交。");
  }

  // Enqueue only after the entire verification batch is recorded, before the
  // failure cascade. The old attempt stays immutable for auditing and scoring.
  private reworkAfterFailure(t: Task, snapshot: InputSnapshot) {
    const root = t.rework ? this.get(t.rework.rootId) : t;
    // Manual retryOf links cannot reset an existing chain's budget or raise
    // its original limit. Keep permissions and context from this submission.
    const chainId = t.retryRoot ?? t.id;
    const chain = [...this.tasks.values()].filter(a => (a.retryRoot ?? a.id) === chainId);
    const last = chain.reverse().find(a => a.rework)?.rework;
    const check = t.verification!;
    const failure = extractFailure(check.command, check.summary, t.inputs);
    const attempt = last?.attempt ?? 0;
    const max = Math.min(last?.max ?? reworkLimit(this.get(chainId).args.maxAutoRework), reworkLimit(root.args.maxAutoRework));
    const rework: Rework = { rootId: root.id, author: root.who, attempt, max, failure, state: "held" };
    const hold = (reason: string) => this.reportRework(t, { ...rework, reason });
    if (last?.state === "held") return hold(last.reason ?? "已转交人工处理");
    if (last?.failure.signature === failure.signature) return hold("连续两次出现相同错误，已停止重试");
    if (attempt >= max) return hold(max ? "已达到自动返工上限" : "本任务已关闭自动返工");
    if (!t.delivered) return hold("修复没有交付文件，请核对实际改动");
    if (!snapshot.root || !snapshot.digests.length) return hold("缺少可靠的文件摘要");
    const binding: DiskBinding = { revision: snapshot.revision, digests: snapshot.digests, paths: t.inputs, root: snapshot.root };
    const args: Request = {
      ...root.args, task: root.args.task, retryOf: t.id, fresh: true, allowNetwork: false,
      resumeId: undefined, apiRoute: undefined, profile: undefined, effectiveEffort: undefined, writePaths: [...t.inputs],
      selection: "自动返工 · 优先原成员 " + root.who,
    };
    try {
      const [id] = this.submitBatch([{ who: root.who, args }], false, false, undefined, {
        previous: t, binding, rework: { ...rework, state: "assigned", attempt: attempt + 1 },
      });
      const next = this.get(id);
      return this.reportRework(next, next.rework!);
    } catch (e) {
      return hold("无法安全安排修复，请组长接手。" + String(e).slice(0, 220));
    }
  }

  beginVerification(ids: string[]) {
    const token = "v" + randomBytes(12).toString("hex");
    const captured = [...new Set(ids)].map((id) => {
      const t = this.get(id);
      if (t.successor) throw new Error("请验证最新返工任务 " + latest(t).id);
      if (t.state !== "done") throw new Error("请先完成任务并批准合并 " + id);
      return { t, snapshot: this.snapshot(t) };
    });
    for (const { t, snapshot } of captured) t.checking = { token, snapshot };
    if (this.store) this.store.transaction(() => {
      for (const { t } of captured) this.store!.save(this.recordFor(t));
    });
    return token;
  }

  verify(ids: string[], command: string, passed: boolean, summary: string, token?: string) {
    const tasks = [...new Set(ids)].map((id) => this.get(id));
    if (tasks.some(t => t.successor)) throw new Error("请验证最新返工任务");
    if (tasks.some((t) => !t.output)) throw new Error("任务尚未结束");
    if (tasks.some((t) => t.checking?.token !== token)) throw new Error("验证编号不匹配或已使用，请重新验证");
    const stale: string[] = [];
    const repairs: { task: Task; snapshot: InputSnapshot }[] = [];
    for (const t of tasks) {
      const start = t.checking?.snapshot;
      t.checking = undefined;
      let current: InputSnapshot | undefined;
      try {
        current = this.snapshot(t);
      } catch {
        // Still record explicit failures, but fail closed on a claimed pass.
      }
      const evidence = start ?? current;
      const check: VerificationRecord = {
        command, summary, status: passed ? "passed" : "failed", source: start ? "snapshot" : "reported",
        revision: evidence?.revision ?? t.revision, digests: evidence?.digests ?? [],
      };
      if ((passed && (t.state !== "done" || !current)) || (t.rework && !start) ||
          (start && (!current || !matches(start, current)))) {
        check.status = "stale";
        check.summary = t.reviewId ? "验证早于审批，请在批准写入后重新验证" : "未交付、文件已变化或无法核对，请重新验证";
        if (t.revision === check.revision && !t.reviewId) t.revision++;
        stale.push(t.id + " " + check.summary);
      }
      const affected = start && current && check.status === "stale" ? changedPaths(start, current) : undefined;
      this.publishVerification(t, check, check.status === "passed" ? current : undefined, affected);
      this.persist(t);
      if (check.status === "passed" && t.rework) this.reportRework(t, { ...t.rework, state: "passed", reason: undefined });
      // Preserve legacy lead reports, but only a matching before/after snapshot
      // of an actual approved delivery can cause an autonomous dispatch.
      if (check.status === "failed" && start && current && (t.delivered || t.rework) &&
          t.state === "done" && !t.discuss && !t.desktop &&
          t.args.mode === "workspace-write" && t.inputs.length && !this.closed) repairs.push({ task: t, snapshot: current });
    }
    for (const { task, snapshot } of repairs) stale.push(this.reworkAfterFailure(task, snapshot));
    this.pump();
    return stale.length ? stale.join("\n") : "已记录 " + tasks.length + " 个任务的验证结果";
  }

  reviewed(reviewId: string, approved: boolean) {
    const t = [...this.tasks.values()].find((t) => t.reviewId === reviewId);
    if (!t) return;
    const review = summarizeReview(t.fileReviews);
    if (review?.pending) return;
    if (review) approved = review.status === "merged";
    else if (approved) this.written(t, t.inputs);
    void observe(t.id, { approved }).catch(() => {});
    void record(t.who, undefined, approved).catch(() => {});
    t.state = approved ? "done" : "failed";
    t.reviewId = undefined;
    t.lease = undefined;
    this.persist(t);
    const written = review?.written ?? 0;
    t.output += approved ? "\n已批准写入" : written ? "\n部分合并，已写入 " + written + " 个文件" : "\n已拒绝全部改动";
    reportTask({ k: "task_review", id: t.id, approved, fileReviews: t.fileReviews });
    if (t.rework && !approved)
      this.reportRework(t, { ...t.rework, state: "held", reason: "返工提案未全部批准，请人工核对。" });
    this.pump();
  }

  cancel(id: string, reason: string) {
    const t = this.get(id);
    if (!this.disconnected && (t.state === "queued" || t.state === "running")) this.store?.requestCancel(id);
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

  private closeIdleStore() {
    if ([...this.tasks.values()].some((t) => t.state === "running")) return;
    this.store?.close();
    this.store = undefined;
  }

  close(disconnected = false) {
    if (this.closed) return;
    this.disconnected = disconnected;
    this.closed = true;
    clearInterval(this.cancelTimer);
    clearInterval(this.verificationTimer);
    clearTimeout(this.retryTimer);
    // A human hold is deliberate. Only park descendants which have never
    // started, after logging the reason. Running workers/reviews and real
    // process crashes still use the Phase 2 interruption journal.
    const parked = new Map<string, string>();
    for (const job of this.tasks.values()) {
      if (awaitingRepairCheck(job) && !job.checking)
        this.reportRework(job, { ...job.rework!, state: "held", reason: "组长已退出，返工结果仍需重新验证" });
      if (held(job)) parked.set(job.id, job.id);
    }
    for (const job of this.tasks.values()) {
      if (job.state !== "queued" || job.startedAt || job.lease || job.cancelled) continue;
      const parent = job.deps.find(d => parked.has(d.id));
      if (parent) parked.set(job.id, parked.get(parent.id)!);
    }
    for (const t of this.tasks.values()) {
      this.stalls.stop(t.id);
      if (t.state === "queued" && parked.has(t.id)) {
        reportTask({ k: "task_suspended", id: t.id, cause: parked.get(t.id) });
        this.store?.settle(t.id, false);
        continue;
      }
      if (t.state === "running" || t.state === "queued") this.cancel(t.id, "对话已结束");
      else if (t.reviewId || t.checking) {
        if (disconnected) this.persist(t);
        else this.store?.settle(t.id, false);
      }
    }
    this.closeIdleStore();
  }

  private details(t: Task) {
    const stale = t.verification?.status === "stale" ? "\n" + t.verification.summary : "";
    const handoff = held(t) ? "\n已挂起，需人工核对。" + t.rework?.reason : "";
    return t.output + stale + handoff + (t.verificationFailure ? "\n验证失败：" + t.verificationFailure : "") + (t.reviewId ? "\n" + reviewText(t.reviewId) : "");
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
    for (;;) {
      ancestors.clear();
      wanted.forEach(visit);
      const done = wanted.filter((t) => !!t.output);
      const review =
        [...ancestors].find((t) => t.reviewId) ??
        [...this.tasks.values()].find((r) => [...ancestors].some((t) => t.state === "queued" && awaitingWrite(r, t)));
      const verify = [...ancestors].find(t => t.state === "queued" && t.deps.some(d => requiresProof(t, d) && needsCheck(d)));
      const prerequisite = verify?.deps.find(d => requiresProof(verify, d) && needsCheck(d)) ?? wanted.find(awaitingRepairCheck);
      // A blocker may be an ancestor outside the requested list. Do not consume
      // unrelated results when the caller explicitly asked for wait_any.
      const blocker = review ?? prerequisite;
      const ready = any && done.length ? [done[0]] : done.length === wanted.length ? done : blocker ? [...new Set([...done, blocker])] : [];
      if (ready.length) {
        const outstanding = wanted.filter((t) => !t.output).map((t) => t.id);
        const header = [
          ...ready.map((t) => [t.id, t.who, stateOf(t), t.reviewId ? "审查编号 " + t.reviewId : "", t.failure ?? ""].filter(Boolean).join(" ")),
          outstanding.length ? "未完成编号 " + outstanding.join(", ") : "",
          prerequisite && held(prerequisite) ? "已挂起，等待人工核对。禁止重复派工或继续自动重试。" : prerequisite && !review ? "请先用 begin_verification 取得验证编号，实际测试后调用 record_verification，前置编号 " + prerequisite.id : "",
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
        return { text: header + "\n" + result + boundedText(notes, 2000), isError: ready.some((t) => held(t) || stateOf(t) === "failed") };
      }
      const steering = seq() > seq0;
      // Antigravity gives up on a tool call after 3 minutes and never learns the task's id. Answer before that.
      const callLimit = legacy ? Number(process.env.MAO_CALL_SEC) * 1000 : 0;
      if (!steering && callLimit > 0 && Date.now() - start >= callLimit) {
        const [t] = wanted;
        return { text: "PENDING · 委派 " + t.id + (t.state === "queued" ? " 还在排队，尚未开始。" : " 仍在运行。") +
          "用 wait_delegation 继续等，勿重复提交。不再需要时用 cancel_delegation 取消。", isError: false };
      }
      if (steering || (!legacy && Date.now() - start >= maxWaitMs)) {
        const first = wanted[0];
        if (legacy) reportTask({ k: "delegate_detached", id: first.id, bg: first.id });
        return {
          text: legacy
            ? "DETACHED delegation: " + first.id + "\n用户发来引导，按新要求 wait_delegation 或 cancel_delegation。"
            : "PENDING · " +
              (steering ? "收到用户引导，请先处理。" : "任务仍在后台运行，思考几分钟没有输出属正常，未超时不要因此取消。") +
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
