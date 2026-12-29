import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as ranking from "../dist/ranking.js";
import { observations, updateObservation } from "../dist/outcomes.js";
import { underLock } from "../dist/board.js";

const now = 1_800_000_000_000;
const row = (id, fields = {}) => ({ id, who: "codex", adapter: "cli", model: "v1", kind: "edit", category: "code",
  ok: true, verified: true, tokens: 400, cached: 200, seconds: 10, at: now, ...fields });
const project = (rows, id = "demo") => ({ id, rows });

test("the five delivery categories are independent of permissions, including documentation writes and test authorship", () => {
  for (const [task, category] of [
    ["修复菜单按钮", "code"], ["补齐回归测试", "test"], ["整理 README.md", "docs"],
    ["审查变更风险", "review"], ["操作桌面并截图", "desktop"],
  ]) assert.equal(ranking.deliveryKind({ task, mode: "workspace-write" }), category);
  assert.equal(ranking.deliveryKind({ task: "foo", category: "docs", kind: "read" }), "docs");
});

test("per-project persisted observations fold a peer repair into the first decision, exact time and raw cost per acceptance", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "performance-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const ids = ["d1111111111111111", "d2222222222222222", "d3333333333333333"];
  await updateObservation(dir, underLock, ids[0], row(ids[0], { verified: false }));
  await updateObservation(dir, underLock, ids[1], row(ids[1], { retryOf: ids[0], who: "peer", tokens: 200, seconds: 6 }));
  await updateObservation(dir, underLock, ids[2], row(ids[2]));
  await updateObservation(dir, underLock, ids[0], { collected: true });
  const report = ranking.deliveryReport([project(observations(dir))], {});
  assert.equal(report.agents.length, 1);
  const [a] = report.agents;
  assert.equal(a.who, "codex");
  assert.equal(a.firstPassRate, 0.5);
  assert.equal(a.averageReworks, 0.5);
  assert.equal(a.averageSeconds, 13);
  assert.equal(a.tokensPerPass, 500);
  assert.equal(a.passed, 2);
  assert.equal(report.projects[0].tokens, 1000);
});

test("unknown verdicts, stale proof, blocked attempts and missing usage do not turn into free successes", () => {
  const rows = [
    row("a", { verified: undefined, approved: true }), row("b", { verified: true, stale: true }),
    row("c", { partial: true, tokens: 80 }), row("d", { reason: "availability", ok: false, tokens: undefined }),
  ];
  const report = ranking.deliveryReport([project(rows)], {});
  const [a] = report.agents;
  assert.equal(a.samples, 1);
  assert.equal(a.passed, 1);
  assert.equal(a.tokensPerPass, undefined);
  assert.equal(report.projects[0].tokens, 880);
  assert.equal(report.projects[0].missing, 1);
  assert.equal(a.tasks, 3);
});

test("time, project, and type filters preserve entire repair chains without joining overlapping project IDs", () => {
  const first = project([row("first", { category: "docs" }), row("old", { at: now - 10_000 }), row("a", { category: "test" })]);
  const second = project([row("first", { who: "agentB", tokens: 10 }), row("a", { tokens: 1, retryOf: "first" })], "other");
  const report = ranking.deliveryReport([first, second], { since: now - 1000, projectId: "demo", category: "docs" });
  assert.equal(report.agents[0].tasks, 1);
  assert.equal(report.agents[0].tokensPerPass, 400);
  assert.equal(report.projects.length, 1);
  assert.equal(ranking.deliveryReport([first, second], { since: now - 1000, category: "code" }).agents[0].tokensPerPass, 11);
});

test("category-specific scheduling is switchable, smooth on cold start and accounts for rework", () => {
  const choices = ["A", "B"].map(who => row(who, { who, category: "docs" }));
  const history = [];
  for (let i = 0; i < 8; i++) for (const who of ["A", "B"]) for (const category of ["docs", "code"])
    history.push(row(who + category + i, { who, category, verified: (who === "B") === (category === "docs") }));
  const environment = { now, history, strategy: "balanced", quota: {}, queue: [], stats: new Map() };
  const choose = fields => ranking.assign([{ choices }], { ...environment, ...fields })[0].who;
  assert.equal(choose({ deliveryRanking: false }), "A");
  assert.equal(choose({ deliveryRanking: true }), "B");
  assert.equal(choose({ deliveryRanking: true, history: [] }), "A");
  const data = [
    row("a", { who: "A", category: "docs", verified: false, seconds: 3, tokens: 100 }),
    row("a2", { who: "A", category: "docs", retryOf: "a", seconds: 7, tokens: 300, cached: 100 }),
    row("b", { who: "B", category: "docs", firstFailed: true }),
  ];
  assert.equal(choose({ deliveryRanking: true, history: data }), "B");
});
