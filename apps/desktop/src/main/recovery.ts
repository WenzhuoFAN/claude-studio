import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { DispatchStore, type StoredTask } from "../../../../packages/bridge/src/dispatchStore";
import { captureInputs, changedPaths } from "../../../../packages/bridge/src/verification";
import type { RunMeta } from "../shared/types";
import type { ActionResult } from "../shared/actions";

export function existingStore(dir: string) {
  if (existsSync(path.join(dir, "dispatch.sqlite")) || existsSync(path.join(dir, "leases.json"))) return new DispatchStore(dir);
}

export function scanDispatch(dir: string) {
  const live = new Set<string>();
  const interrupted = new Map<string, StoredTask>();
  const store = existingStore(dir);
  if (store) {
    try {
      store.reconcile();
      for (const task of store.active()) live.add(task.runId);
      for (const task of store.interrupted()) interrupted.set(task.id, task);
    } finally {
      store.close();
    }
  }
  return { live, interrupted };
}

export class RecoveryChecks {
  private confirmations = new Map<string, { hash: string; ticket: string; expires: number }>();

  check(meta: RunMeta, task: StoredTask, ticket?: string): ActionResult | undefined {
    if (path.resolve(meta.workdir) !== path.resolve(task.project)) throw new Error("项目目录与原任务不一致，请手动核对");
    const root = realpathSync(meta.workdir);
    const cwd = realpathSync(task.cwd);
    const rel = path.relative(root, cwd);
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel))
      throw new Error("工作目录已移出原项目，不能自动继续");
    const baseline = task.checking ?? task.binding;
    if (baseline.unavailable || baseline.revision !== task.revision || (baseline.root && cwd !== baseline.root))
      throw new Error("找不到中断前的文件记录，不能自动接着做。请直接在对话里告诉组长要接着做什么，再点「不用继续」关掉这条提醒");
    const now = captureInputs(cwd, baseline.paths, task.revision);
    const changes = changedPaths(baseline, now);
    if (!changes) throw new Error("工作目录已改变，无法校验任务版本");
    if (!changes.size) { this.confirmations.delete(task.id); return; }
    return this.confirm(task.id, [meta.id, task.interruptedAt, cwd, now.digests], ticket, {
      changed: [...changes].slice(0, 12),
      warning: "中断之后又有 " + changes.size + " 个文件改动过，任务还没有开始。确认后，组长会以现在的文件为准接着做，并重新测试。",
    });
  }

  checkLegacy(meta: RunMeta, key: string, ticket?: string) {
    const now = captureInputs(meta.workdir, ["."], 0);
    return this.confirm(meta.id, [key, now.root, now.digests], ticket, {
      warning: "这个对话没有留下中断前的文件记录，看不出哪些文件改过。确认后，组长会先检查现在的文件，再接着做。",
    });
  }

  private confirm(id: string, state: unknown[], ticket: string | undefined, notice: ActionResult) {
    const confirmation = this.confirmations.get(id);
    this.confirmations.delete(id);
    const hash = createHash("sha256").update(JSON.stringify(state)).digest("hex");
    if (ticket && confirmation?.ticket === ticket && confirmation.hash === hash && confirmation.expires > Date.now()) return;
    const token = randomUUID();
    this.confirmations.set(id, { hash, ticket: token, expires: Date.now() + 120_000 });
    return { ...notice, ticket: token };
  }
}

// Recovery is a new user-initiated turn, never a replay of an old command,
// a permission grant, an isolated copy, or a previous verification token.
export function recoveryMessage(task: StoredTask, changed: boolean) {
  const reviewed = task.fileReviews?.filter(f => f.status !== "pending");
  return [
    "[中断恢复] 仅继续任务 " + task.id + "，原成员 " + task.who + "，原模式 " + task.mode + "。",
    "原任务：" + task.task,
    "工作目录：" + task.cwd + "。原目标：" + (task.writePaths.join("、") || "只读") + "。",
    reviewed?.length ? "已完成的逐文件决策（保留写入，不重做已拒绝的修改）：" + JSON.stringify(reviewed) : "",
    changed ? "磁盘内容已变化，用户已确认以最新版本为准。先核对现有改动，不得用旧副本覆盖。" : "先核对现状，保留已完成的改动。",
    task.dependsOn.length ? "原依赖：" + task.dependsOn.join("、") + "。重新建立前置依赖，未确认前不得派发下游。" : "",
    task.requireVerified ? "必须保持 requireVerified=true，重新验证依赖通过后再继续。" : "",
    task.previous === "verifying" ? "中断点是验证，先重跑测试，不要重复实现。" : "仅将未完成部分通过调度器重新派发，遵循当前权限和逐文件审查。",
    "不要复用上次的验证或授权。需要验证时重新 begin_verification，测试后用新快照 record_verification。",
  ].filter(Boolean).join("\n");
}
