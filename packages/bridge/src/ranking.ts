import type { Candidate, Observation, TaskKind } from "./outcomes.js";
import type { Stats } from "./coordination.js";

/** Relative weights for first-pass rejection, finish time, effective usage and quota pressure. */
export const weights = {
  balanced: [40, 25, 20, 15],
  speed: [35, 45, 10, 10],
  economy: [35, 15, 35, 15],
} as const;

export interface RankingContext {
  strategy: string;
  quota: Record<string, string>;
  queue: string[];
  history: Observation[];
  stats: Map<string, Stats>;
  now: number;
  deliveryRanking?: boolean;
}

export function taskKind(a: { task: string; kind?: TaskKind; mode?: string; discussion?: boolean }): TaskKind {
  if (a.discussion) return "discussion";
  if (a.kind) return a.kind;
  if (/操作桌面|屏幕操作|computer[_ ]use/i.test(a.task)) return "desktop";
  if (a.mode === "workspace-write") return "edit";
  return /(?:^|\s)(?:run tests?|npm test|pytest|跑测试|执行测试)/i.test(a.task) ? "test" : "read";
}

const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const cannotJudge = (o: Observation) => !!o.reason && o.reason !== "execution";
const verdict = (o: Observation) => {
  if (cannotJudge(o) || o.stale) return;
  if (o.firstFailed || o.verified === false || o.verdict === false || o.approved === false || o.ok === false) return 1;
  if (o.verdict === true || o.verified === true) return 0;
  // No verification is unknown. Approval alone means permission to merge.
};
const comparable = (a: Candidate, b: Candidate) => a.kind === b.kind && a.adapter === b.adapter;
const decay = (o: Observation, now: number) => Math.pow(0.5, Math.max(0, now - o.at) / (21 * 86400000));
const proxy = (o: Observation) => (valid(o.tokens) && !o.partial ? o.tokens - 0.9 * Math.min(o.tokens, valid(o.cached) ? o.cached : 0) : undefined);

/** One first-choice observation per chain. A later feedback write may have
 * reordered the file, so follow parent IDs and compare execution timestamps. */
function* chains(history: Observation[]) {
  const children = new Map<string, Observation[]>();
  for (const o of history)
    if (o.retryOf) {
      const list = children.get(o.retryOf) ?? [];
      list.push(o);
      children.set(o.retryOf, list);
    }
  for (const first of history) {
    if (first.retryOf || !first.who || cannotJudge(first)) continue;
    let repairs = 0;
    let raw = valid(first.tokens) ? first.tokens : 0;
    let incomplete = first.partial || !valid(first.tokens) ? 1 : 0;
    let cost = proxy(first),
      runtime = valid(first.seconds) ? first.seconds : undefined;
    const pending = [...(children.get(first.id) ?? [])];
    const seen = new Set([first.id]);
    let last = first;
    while (pending.length) {
      const child = pending.pop()!;
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      const next = proxy(child);
      if (!cannotJudge(child)) {
        repairs++;
        if (child.partial || !valid(child.tokens)) incomplete++;
        if (!valid(child.seconds)) runtime = undefined;
      }
      if (valid(child.tokens)) raw += child.tokens;
      if (next === undefined && !cannotJudge(child)) cost = undefined;
      else if (cost !== undefined) cost += next ?? 0;
      if (valid(child.seconds) && runtime !== undefined) runtime += child.seconds;
      if (child.at >= last.at && !cannotJudge(child)) last = child;
      pending.push(...(children.get(child.id) ?? []));
    }
    yield { first, cost, runtime, repairs, raw, incomplete, decision: verdict({ ...last, firstFailed: false }) };
  }
}

/** Optional local comparison. Aggregate ranges never expose a prompt, path,
 * task ID or member identity. Missing counters cannot lower the cost. */
export function summarize(history: Observation[]) {
  const rows = history.filter((o) => !!o.who);
  const runs = rows.filter((o) => !cannotJudge(o));
  const distribution = (values: number[]) => {
    if (!values.length) return;
    values.sort((a, b) => a - b);
    const median = (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
    return { median, p95: values[Math.ceil(values.length * 0.95) - 1] };
  };
  const quality = { passed: 0, failed: 0, unknown: 0 };
  let spend = 0,
    measuredAcceptances = 0;
  for (const { first, cost, decision } of chains(rows)) {
    const outcome = verdict(first);
    if (outcome === undefined) quality.unknown++;
    else if (outcome) quality.failed++;
    else quality.passed++;
    if (cost !== undefined && decision !== undefined) {
      spend += cost;
      if (!decision) measuredAcceptances++;
    }
  }
  return {
    attempts: rows.length,
    withAlternatives: rows.filter((o) => (o.candidates ?? 1) > 1).length,
    changedChoice: rows.filter((o) => o.legacyChoice && o.legacyChoice !== o.who).length,
    rerouted: rows.filter((o) => o.rerouted).length,
    blocked: rows.filter((o) => o.reason !== "cancelled" && cannotJudge(o)).length,
    cancelled: rows.filter((o) => o.reason === "cancelled").length,
    uncollected: rows.filter((o) => !o.collected).length,
    quality,
    queueSeconds: distribution(runs.flatMap((o) => (valid(o.waitSeconds) ? [o.waitSeconds] : []))),
    elapsedSeconds: distribution(runs.flatMap((o) => (valid(o.waitSeconds) && valid(o.seconds) ? [o.waitSeconds + o.seconds] : []))),
    knownTokens: rows.reduce((n, o) => n + (o.tokens ?? 0), 0),
    cachedTokens: rows.reduce((n, o) => n + (o.cached ?? 0), 0),
    incompleteUsage: runs.filter((o) => proxy(o) === undefined).length,
    measuredAcceptances,
    effectiveTokensPerAcceptance: measuredAcceptances ? Math.round(spend / measuredAcceptances) : undefined,
  };
}


export const deliveryLabels = { code: "编程", test: "测试", docs: "文档", review: "审查", desktop: "电脑操作" } as const;
export type DeliveryKind = keyof typeof deliveryLabels;

// Delivery labels affect statistics only. They must never change the worker's
// sandbox mode, membership, desktop permission or file reservations.
export function deliveryKind(a: { task?: string; kind?: TaskKind; category?: DeliveryKind; mode?: string; discussion?: boolean }): DeliveryKind {
  if (a.category && Object.hasOwn(deliveryLabels, a.category)) return a.category;
  const text = a.task ?? "";
  if (a.kind === "desktop" || /操作桌面|电脑操作|屏幕操作|computer[_ ]use/i.test(text)) return "desktop";
  if (a.kind === "test") return "test";
  if (/^\s*(审查|评审|审核|review|audit|检查风险)|代码审查|code review/i.test(text)) return "review";
  if (/文档|说明书|\b(?:readme|docs?|documentation|changelog)\b|\.md\b/i.test(text)) return "docs";
  if (/测试|验证用例|\b(?:tests?|testing|pytest|jest|vitest|spec)\b/i.test(text)) return "test";
  if (a.discussion || a.kind === "discussion" || a.kind === "read" || a.mode === "read-only") return "review";
  return "code";
}

export interface DeliveryFilter {
  projectId?: string;
  since?: number;
  category?: DeliveryKind;
}
export interface ProjectHistory {
  id: string;
  rows: Observation[];
  lifetimeTokens?: number;
  unknownCalls?: number;
  budget?: number;
}

// Count each original choice once, including the actual spent tokens and
// runtime of later repairs (even by a replacement). A missing measurement
// cannot be treated as a free delivery. The first attempt sets the cohort.
export function deliveryReport(histories: ProjectHistory[], filter: DeliveryFilter) {
  const stats = new Map<string, {
    who: string; tasks: number; samples: number; first: number; passed: number; repairs: number;
    timed: number; seconds: number; cost: number; measured: number;
  }>();
  const projects = [];
  for (const p of histories) {
    if (filter.projectId && filter.projectId !== p.id) continue;
    let tokens = 0, missing = 0, tasks = 0, passed = 0;
    for (const chain of chains(p.rows)) {
      const { first, runtime, decision, repairs, raw, incomplete } = chain;
      if ((filter.since && first.at < filter.since) || (filter.category && filter.category !== deliveryKind(first))) continue;
      const a = stats.get(first.who) ?? { who: first.who, tasks: 0, samples: 0, first: 0, passed: 0,
        repairs: 0, timed: 0, seconds: 0, cost: 0, measured: 0 };
      stats.set(first.who, a);
      a.tasks++; tasks++;
      a.repairs += repairs;
      const outcome = verdict(first);
      if (outcome !== undefined) { a.samples++; if (outcome === 0 && !repairs) a.first++; }
      if (runtime !== undefined) { a.seconds += runtime; a.timed++; }
      tokens += raw;
      missing += incomplete;
      if (decision === 0) {
        a.passed++; passed++;
        if (!incomplete) { a.cost += raw; a.measured++; }
      }
    }
    projects.push({ id: p.id, tasks, passed, tokens, missing, lifetimeTokens: p.lifetimeTokens ?? tokens,
      unknownCalls: p.unknownCalls ?? missing, budget: p.budget, limited: p.rows.length >= 1024 });
  }
  const agents = [...stats.values()].map(a => ({
    who: a.who, tasks: a.tasks, samples: a.samples, first: a.first, passed: a.passed, measured: a.measured,
    firstPassRate: a.samples ? a.first / a.samples : undefined,
    averageReworks: a.repairs / a.tasks,
    averageSeconds: a.timed ? a.seconds / a.timed : undefined,
    tokensPerPass: a.measured ? a.cost / a.measured : undefined,
  })).sort((a, b) => (b.firstPassRate ?? -1) - (a.firstPassRate ?? -1) || a.averageReworks - b.averageReworks ||
    b.samples - a.samples || (a.averageSeconds ?? Infinity) - (b.averageSeconds ?? Infinity) || a.who.localeCompare(b.who));
  return { agents, projects };
}
export type DeliveryReport = ReturnType<typeof deliveryReport>;

export function estimate(c: Candidate, env: RankingContext) {
  // Five virtual observations anchor cold starts. A task without an outcome
  // updates time and usage but cannot improve estimated first-pass quality.
  let trials = 5,
    rejected = 1.25,
    seconds = 5 * 60,
    times = 5,
    usage = 5 * 40000,
    measured = 5;
  let actual = 0,
    bad = 0,
    duration = 0,
    elapsed = 0,
    spend = 0,
    known = 0;
  let accepted = 3.75,
    decided = 5;
  let repairCount = 0;
  const useDelivery = env.deliveryRanking && !!c.category;
  for (const { first: o, runtime, cost, decision, repairs } of chains(env.history)) {
    if (!comparable(o, c) || (o.who === c.who && o.model !== c.model)) continue;
    if (useDelivery && deliveryKind(o) !== c.category) continue;
    const w = decay(o, env.now);
    const own = o.who === c.who && o.model === c.model;
    const feedback = verdict(o);
    if (feedback !== undefined) {
      if (own) {
        actual += w;
        bad += w * feedback;
      }
      trials += w;
      rejected += w * feedback;
    }
    if (useDelivery && own && feedback !== undefined) repairCount += repairs * w;
    if (own && decision !== undefined) {
      decided += w;
      if (!decision) accepted += w;
    }
    if (runtime !== undefined) {
      if (own) {
        duration += w * runtime;
        elapsed += w;
      }
      seconds += w * runtime;
      times += w;
    }
    if (cost !== undefined) {
      if (own) {
        spend += w * cost;
        known += w;
      }
      usage += w * cost;
      measured += w;
    }
  }
  // Older untyped aggregates only inform the legacy public choose() interface.
  const old = c.adapter === "legacy" ? env.stats.get(c.who) : undefined;
  if (old) {
    bad = old.failed + old.rejected;
    actual = bad;
    elapsed = old.completed;
    duration = old.seconds;
    spend = old.uncachedTokens + (old.failedUncachedTokens ?? 0);
    known = old.measured + (old.failedMeasured ?? 0);
  }
  // Retain the five virtual samples and strategy weights. Repeated rework
  // raises risk within the remaining headroom; no samples add no penalty.
  const baseRisk = (bad + (5 * rejected) / trials) / (actual + 5);
  const risk = baseRisk + (1 - baseRisk) * 0.25 * repairCount / (actual + 5 + repairCount);
  const time = (duration + (5 * seconds) / times) / (elapsed + 5);
  // Effective usage per accepted chain. A successful retry can resolve a
  // first-pass failure but cannot erase the tokens spent on it.
  const cost = (spend + (5 * usage) / measured) / (known + 5) / (accepted / decided);
  const quota = env.quota[c.who];
  const pressure = quota === "少" ? 1 : quota === "多" ? 0 : 0.5;
  return { risk, time, cost, pressure, samples: Math.round(actual), measured: Math.round(known) };
}

export interface Job {
  choices: Candidate[];
}
const normalize = (v: number, reference: number) => v / (v + reference);
export function assign(jobs: Job[], env: RankingContext) {
  const w = env.strategy === "speed" ? weights.speed : env.strategy === "economy" ? weights.economy : weights.balanced;
  if (jobs.some((j) => !j.choices.length)) throw new Error("没有可用候选成员");
  const seen = new Map<string, number>();
  // Each member contributes one column per possible serialized execution slot.
  for (const j of jobs) for (const c of j.choices) seen.set(c.who, (seen.get(c.who) ?? 0) + 1);
  const slots = [...seen].flatMap(([who, count]) =>
    Array.from({ length: count }, (_, n) => ({ who, n: n + env.queue.filter((x) => x === who).length })),
  );
  const cache = new Map<string, ReturnType<typeof estimate>>();
  const rows = jobs.map((j, i) => {
    const candidates = j.choices.map((c) => {
      const key = JSON.stringify([c.who, c.adapter, c.kind, c.model, c.category]);
      if (!cache.has(key)) cache.set(key, estimate(c, env));
      return cache.get(key)!;
    });
    const avg = (key: "time" | "cost") => Math.max(1, candidates.reduce((total, x) => total + x[key], 0) / candidates.length);
    const referenceTime = avg("time"),
      referenceCost = avg("cost");
    return slots.map((slot) => {
      const rank = j.choices.findIndex((c) => c.who === slot.who);
      if (rank < 0) return;
      const estimate = candidates[rank];
      const components = [
        estimate.risk,
        normalize(estimate.time * (slot.n + 1), referenceTime),
        normalize(estimate.cost, referenceCost),
        estimate.pressure,
      ];
      const score = components.reduce((n, v, k) => n + v * w[k], 0);
      // Stable preferences only break ties, preserving the caller's choice order.
      return { who: slot.who, score: score + rank * 1e-8 * (jobs.length - i), estimate, queue: slot.n };
    });
  });
  const columns = minimumMatching(rows.map((row) => row.map((cost) => cost?.score ?? 1e6)));
  return columns.map((col, i) => rows[i][col]!);
}

// Rectangular Hungarian assignment. At most eight rows, with a feasible
// private fallback slot for every candidate of every submitted task.
function minimumMatching(cost: number[][]) {
  const n = cost.length,
    m = cost[0]?.length ?? 0;
  const u = Array(n + 1).fill(0),
    v = Array(m + 1).fill(0),
    p = Array(m + 1).fill(0),
    way = Array(m + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j = 0;
    const slack = Array(m + 1).fill(Infinity),
      used = Array(m + 1).fill(false);
    do {
      used[j] = true;
      const row = p[j];
      let delta = Infinity,
        next = 0;
      for (let k = 1; k <= m; k++)
        if (!used[k]) {
          const reduced = cost[row - 1][k - 1] - u[row] - v[k];
          if (reduced < slack[k]) {
            slack[k] = reduced;
            way[k] = j;
          }
          if (slack[k] < delta) {
            delta = slack[k];
            next = k;
          }
        }
      if (!next) throw new Error("批量分派数据无效");
      for (let k = 0; k <= m; k++) {
        if (used[k]) {
          u[p[k]] += delta;
          v[k] -= delta;
        } else slack[k] -= delta;
      }
      j = next;
    } while (p[j] !== 0);
    do {
      const previous = way[j];
      p[j] = p[previous];
      j = previous;
    } while (j !== 0);
  }
  const result = Array<number>(n);
  for (let k = 1; k <= m; k++) if (p[k]) result[p[k] - 1] = k - 1;
  return result;
}
