import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Coordination, CoordinationCommand, ModulePlan, ReleaseChoice } from "../shared/coordination";
import type { RunMeta } from "../shared/types";

// Keep event cursors, inventory and capabilities out of model and renderer payloads.
export interface Plan extends Coordination {
  epoch: number;
  observed: Record<string, string>;
  pending?: string;
  attempts?: number;
  retired?: string[];
  batch?: string;
  request?: "build" | "publish";
  consent?: string;
  sent?: Record<string, string>;
}

export function initialCoordination(projectId: string): Plan {
  return {
    projectId,
    revision: 0,
    epoch: 0,
    mode: "managed",
    paused: false,
    releasePaused: false,
    modules: {},
    observed: {},
    goal: "",
    version: "",
    notes: "",
    remote: "",
    target: "main",
    history: [],
  };
}
export function validKey(id: string) {
  return typeof id === "string" && /^[\w-]{1,100}$/.test(id) && !Object.hasOwn(Object.prototype, id);
}

export class Plans {
  private dir: string;
  private data = new Map<string, Plan>();
  constructor(root: string, owner: string) {
    this.dir = path.join(root, "coordination", createHash("sha256").update(owner).digest("hex"));
  }

  private file(id: string) {
    if (!validKey(id)) throw new Error("项目编号无效");
    return path.join(this.dir, id + ".json");
  }

  get(id: string): Plan {
    if (!this.data.has(id)) {
      const file = this.file(id);
      const saved: Plan = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : initialCoordination(id);
      if (saved.projectId !== id || !saved.modules || !saved.observed || !Array.isArray(saved.history))
        throw new Error("无法读取项目统筹档案");
      this.data.set(id, saved);
    }
    return this.data.get(id)!;
  }

  save(c: Plan) {
    const file = this.file(c.projectId);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = file + "." + randomUUID();
    writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 });
    renameSync(tmp, file);
    this.data.set(c.projectId, c);
  }
}

export function logDecision(c: Plan, text: string, runId?: string) {
  c.history.unshift({ at: Date.now(), text: text.slice(0, 2400), runId });
  c.history.length = Math.min(500, c.history.length);
}

const stopped = "停止使用原候选 · ";
/** Candidates this plan has given up. Their branches are of no use any more. */
export function abandonedCandidates(c: Plan) {
  return c.history.flatMap((h) => {
    const commit = h.text.startsWith(stopped) && h.text.slice(stopped.length).match(/^[a-f0-9]{40}\b/)?.[0];
    return commit && commit !== c.release?.candidate ? [commit] : [];
  });
}

export function invalidate(c: Plan) {
  if (c.release?.stage === "published") return;
  c.revision++;
  if (c.release?.candidate || c.release?.runId) {
    logDecision(c, stopped + (c.release.candidate ?? "") + " · " + (c.release.url ?? c.release.detail));
  }
  delete c.release;
  delete c.request;
  delete c.batch;
  delete c.consent;
}

function forgetReview(m: ModulePlan) {
  delete m.verdict;
  delete m.evidence;
  delete m.reviewedAt;
}

export function hasAccess(c: Plan, id: string, write: boolean) {
  if (!validKey(id) || c.paused || c.retired?.includes(id) || id === c.runId) return false;
  const scope = c.modules[id]?.scope;
  return scope !== "excluded" && (!write || scope !== "manual");
}

export function editPlan(c: Plan, cmd: CoordinationCommand) {
  const check = (v: string, size: number) => typeof v === "string" && v.length <= size;
  if (cmd.action === "mode" || cmd.action === "setup") {
    if (!["assist", "managed", "auto"].includes(cmd.mode)) throw new Error("无效的管理模式");
    if (cmd.action === "setup") {
      if (!validKey(cmd.lead) || !check(cmd.goal, 4000) || !cmd.goal.trim()) throw new Error("请选择负责人并填写统筹目标");
      c.goal = cmd.goal.trim();
      c.lead = cmd.lead;
    }
    c.mode = cmd.mode;
    logDecision(
      c,
      (cmd.action === "setup" ? "指定负责人 " + c.lead + " · " : "") +
        { assist: "协调模式", managed: "自主管理", auto: "全自动" }[c.mode],
    );
  } else if (cmd.action === "pause" || cmd.action === "pauseRelease") {
    if (typeof cmd.on !== "boolean") throw new Error("无效的暂停状态");
    if (cmd.action === "pause") c.paused = cmd.on;
    else c.releasePaused = cmd.on;
    logDecision(c, (cmd.on ? "已暂停" : "已恢复") + (cmd.action === "pause" ? "项目统筹" : "发布"));
  } else if (cmd.action === "scope" || cmd.action === "lock") {
    if (!validKey(cmd.id) || cmd.id === c.runId) throw new Error("不可调整此对话");
    const m = (c.modules[cmd.id] ??= { scope: "managed" });
    if (cmd.action === "scope") {
      if (!["managed", "manual", "excluded"].includes(cmd.scope)) throw new Error("无效的管理范围");
      m.scope = cmd.scope;
      if (m.scope === "excluded") {
        forgetReview(m);
        delete m.choice;
        delete m.reason;
        delete m.lock;
      }
      logDecision(c, { managed: "恢复统筹", manual: "用户接管", excluded: "用户已排除" }[m.scope], cmd.id);
    } else {
      if (m.scope === "excluded" || !["include", "defer", "clear"].includes(cmd.lock)) throw new Error("请先恢复管理");
      if (cmd.lock === "clear") delete m.lock;
      else m.lock = cmd.lock;
      logDecision(
        c,
        { include: "用户指定本次必发", defer: "用户指定本次延期", clear: "用户解除发布锁定" }[cmd.lock],
        cmd.id,
      );
    }
  } else if (cmd.action === "plan") {
    if (!check(cmd.version, 60) || (cmd.version && !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(cmd.version)))
      throw new Error("版本号请使用 2.6.0 这样的格式");
    if (!check(cmd.target, 180) || !/^[a-zA-Z0-9][\w./-]*$/.test(cmd.target) || /(\.\.|\/\/|\.lock$|[/.]$)/.test(cmd.target))
      throw new Error("请填写有效的目标分支");
    if (
      !check(cmd.remote, 500) ||
      (cmd.remote &&
        !/^(?:https:\/\/[\w.-]+(?::\d+)?\/|git@[\w.-]+:|ssh:\/\/git@[\w.-]+(?::\d+)?\/)[\w./-]+$/.test(cmd.remote))
    )
      throw new Error("请使用不含凭据的 HTTPS 或 Git SSH 仓库地址");
    if (!check(cmd.notes, 8000)) throw new Error("发布说明过长");
    if (c.release?.stage === "published") throw new Error("请先开启下一批次");
    c.version = cmd.version;
    c.notes = cmd.notes;
    c.remote = cmd.remote;
    c.target = cmd.target;
    logDecision(c, cmd.version ? "用户设定发布目标 v" + cmd.version + " · " + cmd.target : "已清除发布目标");
  } else if (cmd.action === "next") {
    if (c.release?.stage !== "published") throw new Error("当前批次尚未完成");
    for (const m of Object.values(c.modules)) {
      delete m.lock;
      delete m.choice;
      delete m.reason;
      delete m.commit;
      delete m.base;
      delete m.ancestry;
      delete m.owned;
      forgetReview(m);
    }
    c.version = c.notes = "";
    delete c.release;
    logDecision(c, "进入下一发布批次");
  } else throw new Error("无效的用户操作");
  if (c.release?.stage === "published" && ["pause", "pauseRelease", "mode", "setup"].includes(cmd.action)) {
    delete c.consent;
    c.revision++;
  }
  c.epoch++;
  c.attempts = 0;
  delete c.attention;
  delete c.sent;
  invalidate(c);
}

export function decideModule(c: Plan, id: string, choice: ReleaseChoice, reason: string) {
  if (c.mode === "assist" || !hasAccess(c, id, true)) throw new Error("此模块未授权自动规划");
  const m = (c.modules[id] ??= { scope: "managed" });
  if (m.lock && m.lock !== choice) throw new Error("用户已锁定本次发布决定");
  if (m.choice === choice && reason === m.reason) return;
  m.choice = choice;
  m.reason = reason;
  invalidate(c);
  logDecision(c, (choice === "include" ? "纳入本次 · " : "延期 · ") + reason, id);
}

export function recordReview(
  c: Plan,
  id: string,
  verdict: "passed" | "rework",
  evidence: string,
  commit?: string,
  base?: string,
  ancestry?: string[],
  owned?: string[],
) {
  if (!hasAccess(c, id, false)) throw new Error("模块已排除");
  const m = (c.modules[id] ??= { scope: "managed" });
  if (!evidence.trim()) throw new Error("请提供独立验收记录");
  if (m.verdict === verdict && m.commit === commit && m.evidence === evidence && m.base === base &&
      String(m.owned ?? "") === String(owned ?? "")) return;
  if (verdict === "passed" || commit) Object.assign(m, { commit, base, ancestry, owned });
  Object.assign(m, { verdict, evidence, reviewedAt: Date.now() });
  invalidate(c);
  logDecision(c, (verdict === "passed" ? "验收通过 · " : "需返工 · ") + evidence, id);
}

export function updateModules(c: Plan, runs: Pick<RunMeta, "id" | "status" | "endedAt" | "startedAt">[]) {
  const changes: string[] = [];
  const visible = new Set<string>();
  for (const m of runs) {
    if (!hasAccess(c, m.id, false)) continue;
    visible.add(m.id);
    const plan = (c.modules[m.id] ??= { scope: "managed" });
    const stamp = m.status + "-" + (m.endedAt ?? m.startedAt);
    const previous = c.observed[m.id];
    if (previous === stamp) continue;
    c.observed[m.id] = stamp;
    changes.push(m.id);
    if (plan.verdict && (m.status === "running" || m.status === "waiting" || previous !== undefined || (m.endedAt ?? 0) > (plan.reviewedAt ?? 0)))
      forgetReview(plan);
  }
  for (const id of Object.keys(c.observed)) {
    if (visible.has(id)) continue;
    delete c.observed[id];
    const plan = c.modules[id];
    if (plan) forgetReview(plan);
    changes.push(id);
  }
  if (
    changes.length &&
    changes.some((id) => {
      const m = c.modules[id];
      return !m || (m.lock ?? m.choice) !== "defer";
    })
  )
    invalidate(c);
  return changes;
}

const deferred = (m: ModulePlan) => m.scope === "excluded" || (m.lock ?? m.choice) === "defer";

/** Commits of modules that stay out of this batch, by the user's or the manager's decision. */
export function heldCommits(c: Plan) {
  return new Set(Object.values(c.modules).flatMap((m) => (deferred(m) ? [m.commit, ...(m.owned ?? [])] : [])).filter((sha) => sha !== undefined));
}

/** Conversations in the shared folder commit to one branch. Every commit on it
 * must have been named by the module it belongs to, a later head alone would
 * carry someone else's work into the release. */
export function unassignedCommits(c: Plan) {
  const covered = new Set<string>();
  const shared = new Set<string>();
  for (const m of Object.values(c.modules)) {
    if (deferred(m) || m.verdict !== "passed" || !m.commit) continue;
    for (const sha of [m.commit, ...(m.owned ?? [])]) covered.add(sha);
    for (const sha of m.ancestry ?? []) (m.tree?.start ? covered : shared).add(sha);
  }
  const held = heldCommits(c);
  return [...shared].filter((sha) => !covered.has(sha) || held.has(sha));
}

export function eligible(c: Plan) {
  if (
    c.mode === "assist" ||
    !c.runId ||
    !c.remote ||
    !c.target ||
    !c.version ||
    c.paused ||
    c.releasePaused ||
    c.release?.stage === "published"
  )
    return false;
  let included = 0;
  for (const [id, m] of Object.entries(c.modules)) {
    if (deferred(m)) continue;
    if (
      (m.lock ?? m.choice) !== "include" ||
      m.verdict !== "passed" ||
      !m.commit ||
      !m.base ||
      /^(running|waiting)-/.test(c.observed[id] ?? "")
    )
      return false;
    included++;
  }
  return included > 0 && !unassignedCommits(c).length;
}
