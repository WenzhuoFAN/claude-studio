import assert from "node:assert/strict";
import { test } from "node:test";
import { assign, weights, estimate, taskKind } from "../dist/ranking.js";

const profile = { kind: "read", model: "base", adapter: "openai" };
const job = (ids) => ({ choices: ids.map((who) => ({ ...profile, who })) });
const empty = { strategy: "balanced", quota: {}, queue: [], history: [], stats: new Map(), now: Date.now() };
const record = (who, overrides = {}) => ({ ...profile, who, id: who, at: empty.now, seconds: 60, tokens: 40000, ok: true, ...overrides });
test("all 3,375 permutations of three equal independent tasks match exhaustive optimal rounds, in submission order", () => {
  const lists = [];
  const visit = (ids = []) => {
    if (ids.length) lists.push(ids);
    for (const id of ["A", "B", "C"]) if (!ids.includes(id)) visit([...ids, id]);
  };
  visit();
  let tested = 0,
    rounds = 0;
  for (const a of lists)
    for (const b of lists)
      for (const c of lists) {
        const slots = [a, b, c];
        const selected = assign(slots.map(job), empty).map((x) => x.who);
        assert.ok(slots.every((ids, i) => ids.includes(selected[i])));
        const cost = (ids) => Math.max(...ids.map((x) => ids.filter((y) => x === y).length));
        const min = Math.min(...a.flatMap((x) => b.flatMap((y) => c.map((z) => cost([x, y, z])))));
        assert.equal(cost(selected), min, JSON.stringify(slots));
        tested++;
        rounds += min;
      }
  assert.deepEqual([tested, rounds], [3375, 3639]);
});
test("weights emphasize acceptance, time and cost respectively, honour pins and deterministic ties", () => {
  assert.deepEqual(weights.balanced, [40, 25, 20, 15]);
  assert.deepEqual(weights.speed, [35, 45, 10, 10]);
  assert.deepEqual(weights.economy, [35, 15, 35, 15]);
  for (const strategy of Object.keys(weights)) {
    const pick = (choices, rest = {}) => assign([job(choices)], { ...empty, strategy, ...rest })[0].who;
    assert.equal(pick(["B", "A"]), "B");
    assert.equal(pick(["A"], { quota: { A: "少" }, queue: ["A", "A"] }), "A");
    assert.equal(pick(["A", "B"], { queue: ["A"] }), "B");
    assert.equal(pick(["A", "B"], { history: [record("A", { tokens: 240000 }), record("B")] }), "B");
  }
});
test("first-pass quality is isolated by type, model and adapter, no credit for execution or approval alone", () => {
  const sample = job(["A"]).choices[0];
  const score = (history) => estimate(sample, { ...empty, history }).risk;
  assert.equal(score([record("A", { approved: true })]), score([]));
  assert.ok(score([record("A", { verified: false })]) > score([]));
  assert.ok(score([record("A", { verdict: false, approved: true })]) > score([]));
  assert.ok(score([record("A", { verdict: true })]) < score([]));
  assert.ok(score([record("A", { firstFailed: true, verified: true })]) > score([]));
  assert.equal(score([record("A", { verdict: false, kind: "discussion" })]), score([]));
  assert.equal(score([record("A", { verdict: false, model: "different" })]), score([]));
  assert.equal(score([record("A", { verdict: false, adapter: "cli" })]), score([]));
  for (const reason of ["availability", "environment", "cancelled"]) assert.equal(score([record("A", { ok: false, reason })]), score([]));
  assert.ok(score([record("A", { verdict: false, at: empty.now - 120 * 86400000 })]) < score([record("A", { verdict: false })]));
  assert.equal(taskKind({ task: "改动程序", mode: "workspace-write" }), "edit");
  assert.equal(taskKind({ task: "read", discussion: true }), "discussion");
  assert.equal(taskKind({ task: "run tests", kind: "test" }), "test");
});
test("retry and failed costs are attributed to the initial choice, incomplete usage cannot win as a free task", () => {
  const sample = job(["A"]).choices[0],
    cost = (history) => estimate(sample, { ...empty, history }).cost;
  const first = record("A", { ok: false, tokens: 120000 });
  const second = record("B", { retryOf: "A", tokens: 80000, verdict: true });
  assert.ok(cost([first, second]) > cost([first]));
  assert.ok(cost([record("A", { tokens: 240000 })]) > cost([record("A", { tokens: 240000, cached: 200000 })]));
  assert.equal(cost([record("A", { tokens: 1, partial: true })]), cost([]));
});

test("an observed first failure cannot be rewarded or tie with a cold start, and accepted work carries lower expected cost", () => {
  const bad = record("A", { verdict: false }),
    good = record("B", { verdict: true });
  const current = { ...empty, history: [bad] };
  assert.equal(assign([job(["A", "B"])], current)[0].who, "B");
  const ctx = { ...empty, history: [bad, good] };
  const [a, b] = job(["A", "B"]).choices.map((c) => estimate(c, ctx));
  assert.ok(a.risk > b.risk);
  assert.ok(a.cost > b.cost);
});
test("the selected option responds to the strategy on conflicting time and usage", () => {
  const history = Array.from({ length: 12 }, (_, i) => [
    record("fast", { id: "fast" + i, seconds: 20, tokens: 160000 }),
    record("cheap", { id: "cheap" + i, seconds: 200, tokens: 18000 }),
  ]).flat();
  const pick = (strategy) => assign([job(["cheap", "fast"])], { ...empty, history, strategy })[0].who;
  assert.equal(pick("speed"), "fast");
  assert.equal(pick("economy"), "cheap");
});

test("rework contributes once to the original choice, including duration and cost, not a second first choice", () => {
  const first = record("A", { ok: false, seconds: 10, tokens: 3000 });
  const retry = record("B", { retryOf: "A", seconds: 100, tokens: 15000, verdict: true });
  const current = { ...empty, history: [first, retry] };
  const [a, b] = job(["A", "B"]).choices.map((c) => estimate(c, current));
  assert.equal(a.measured, 1);
  assert.equal(b.measured, 0);
  assert.equal(b.samples, 0);
  const folded = estimate(job(["A"]).choices[0], {
    ...empty,
    history: [record("A", { firstFailed: true, seconds: 110, tokens: 18000, verdict: true })],
  });
  assert.deepEqual(a, folded);
});

test("local scheduling diagnostics report one first pass per chain and only complete end-to-end measurements", async () => {
  const { summarize } = await import("../dist/ranking.js");
  const history = [
    record("A", { seconds: 10, waitSeconds: 2, tokens: 300, cached: 200, ok: false, collected: true }),
    record("B", { seconds: 11, waitSeconds: 4, tokens: 800, retryOf: "A", verified: true, collected: true }),
    record("C", { seconds: 29, waitSeconds: 1, partial: true, tokens: 50, candidates: 2, legacyChoice: "C" }),
    record("D", { seconds: 8, waitSeconds: 0, verified: true, tokens: 80, collected: true }),
    record("E", { reason: "dependency", seconds: undefined, tokens: undefined, ok: false, collected: true }),
    { id: "orphan", verified: true, at: empty.now },
  ];
  const result = summarize(history);
  assert.equal(result.attempts, 5);
  assert.equal(result.blocked, 1);
  assert.equal(result.uncollected, 1);
  assert.deepEqual(result.quality, { passed: 1, failed: 1, unknown: 1 });
  assert.deepEqual(result.elapsedSeconds, { median: 13.5, p95: 30 });
  assert.deepEqual(result.queueSeconds, { median: 1.5, p95: 4 });
  assert.equal(result.knownTokens, 1230);
  assert.equal(result.cachedTokens, 200);
  assert.equal(result.incompleteUsage, 1);
  assert.equal(result.measuredAcceptances, 2);
  assert.equal(result.effectiveTokensPerAcceptance, 500);
});
