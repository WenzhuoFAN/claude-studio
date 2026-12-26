import { test } from "node:test";
import assert from "node:assert/strict";
import { allWork, deriveCards, deriveTasks, blockedBy, dispatchUsage, recentTasks, turnUsageDetails } from "../src/renderer/src/derive.ts";

test("Claude usage shows the input breakdown, leaving incomplete and older results intact", () => {
  const turn = { k: "result", tokens: 31148, cachedTokens: 20760, cacheCreationTokens: 10373, outputTokens: 13 };
  const detail = turnUsageDetails(turn);
  for (const line of ["本轮合计 31,148", "缓存读取 20,760", "缓存写入 10,373", "其他输入 2", "输出 13"]) assert.ok(detail.includes(line), line);
  assert.match(detail, /不等于/);
  for (const patch of [{ cacheCreationTokens: undefined }, { cacheCreationTokens: 32000 }, { outputTokens: undefined }, { missingUsage: 1 }]) {
    const legacy = turnUsageDetails({ ...turn, ...patch });
    assert.doesNotMatch(legacy, /其他输入|缓存写入/);
    assert.match(legacy, /缓存读取 20,760/);
  }
  assert.match(turnUsageDetails({ ...turn, cachedTokens: 0, cacheCreationTokens: 0 }), /其他输入 31,135/);
  assert.equal(turnUsageDetails({ k: "result", missingUsage: 1 }), undefined);
});

test("Claude explains the automatic tool choice without inventing a mode for old receipts", () => {
  const turn = { k: "result", tokens: 100, cachedTokens: 90, cacheCreationTokens: 3, outputTokens: 4 };
  assert.match(turnUsageDetails({ ...turn, claudeMode: "auto" }), /自动.*文字.*未加载工具/);
  assert.match(turnUsageDetails({ ...turn, claudeMode: "explicit" }), /按.*要求.*未加载工具/);
  assert.match(turnUsageDetails({ ...turn, claudeMode: "restored" }), /恢复工具.*合并/);
  assert.match(turnUsageDetails({ ...turn, claudeMode: "normal" }), /工作组.*权限/);
  assert.doesNotMatch(turnUsageDetails(turn), /工具|工作组/);
  assert.match(turnUsageDetails({ ...turn, replyMode: "auto" }), /自动.*省去工作室/);
  assert.match(turnUsageDetails({ ...turn, replyMode: "restored" }), /恢复工具.*合并/);
  assert.doesNotMatch(turnUsageDetails({ ...turn, replyMode: "auto" }), /未加载工具/);
  assert.match(turnUsageDetails({ k: "result", missingUsage: 1, claudeMode: "auto" }), /未加载工具/);
});

const request = (id, extra) => ({ k: "delegate", who: "codex", id, queued: true, task: "Fix billing", ...extra });
const result = (id, extra) => ({ k: "delegate_result", id, ok: true, files: [], ...extra });
const verdict = (id, pass) => ({ k: "verdict", id, pass, text: "review " + id });
const derive = (...events) => deriveTasks(deriveCards(events.map((e, i) => ({ ...e, t: 1000 * i }))));

test("P0-3 scheduler reasons stay authoritative even without the predecessor page", async () => {
  const { waitText } = await import("../src/renderer/src/derive.ts");
  for (const [waitReason, expected] of [
    [{ kind: "verification", taskId: "missing" }, "等待 #missing 完成测试"],
    [{ kind: "approval", taskId: "missing" }, "等待 #missing 批准合并"],
    [{ kind: "member", agentId: "codex" }, "等待 ChatGPT 空闲"],
    [{ kind: "external_files" }, "等待其他对话释放文件"],
    [{ kind: "quota", agentId: "codex", retryAt: 1000 }, "等待模型额度恢复"],
    [{ kind: "capacity" }, "等待并发名额"],
  ]) {
    const { byId } = derive(request("d", { dependsOn: ["missing"], requireVerified: true }), { k: "task_wait", id: "d", waitReason });
    const c = byId.get("d").card;
    assert.deepEqual(c.waitReason, waitReason);
    assert.equal(waitText(c, byId), expected);
    assert.deepEqual(blockedBy(c, byId), waitReason.taskId ? ["missing"] : []);
  }
});

test("P0-2 exiting with pending files preserves approved writes and never invents a rejection", () => {
  const fileReviews = [{ path: "A.ts", status: "approved_written" }, { path: "B.ts", status: "pending" }];
  const { tasks } = derive(request("a"), result("a", { reviewId: "r" }), { k: "task_review_progress", id: "a", fileReviews }, { k: "exit", code: 0 });
  assert.equal(tasks[0].state.label, "部分合并");
  assert.equal(tasks[0].current.expired, true);
  assert.deepEqual(tasks[0].current.fileReviews, fileReviews);
});

test("P0-2 partial merges, all rejected and stale tests stay distinct across filters and member totals", () => {
  const written = { path: "A.ts", status: "approved_written" };
  const rejected = { path: "B.ts", status: "rejected" };
  const model = derive(
    request("partial"), result("partial", { reviewId: "r" }),
    { k: "task_review", id: "partial", approved: false, fileReviews: [written, rejected] },
    request("rejected"), result("rejected", { reviewId: "r2" }),
    { k: "task_review", id: "rejected", approved: false, fileReviews: [rejected] },
    request("stale"), result("stale"), { k: "verification", id: "stale", passed: false, status: "stale" },
  );
  assert.deepEqual(model.tasks.map((t) => t.state.label), ["部分合并", "已拒绝", "需重新验证"]);
  assert.equal(model.counts.partial, 1);
  assert.equal(model.counts.failed, 1);
  assert.equal(model.counts.done, 0);
  const member = dispatchUsage(model, [], {}).members.get("codex");
  assert.equal(member.partial, 1);
  assert.equal(member.failed, 1);
  assert.equal(member.reverify, 1);
});

test("three rounds of rework are still one task, with a history for every agent and attempt", () => {
  const { tasks, byId, counts, passed, reworks } = derive(
    request("a"),
    result("a", { tokens: 10 }),
    verdict("a", false),
    request("b", { parentId: "a" }),
    result("b", { tokens: 20 }),
    verdict("b", false),
    request("c", { parentId: "b", who: "gemini" }),
    result("c", { tokens: 30 }),
    verdict("c", false),
    request("d", { parentId: "c", task: "finish it" }),
    result("d", { tokens: 40 }),
    verdict("d", true),
    request("other"),
    result("other"),
  );
  assert.equal(tasks.length, 2);
  assert.equal(counts.done, 2);
  assert.equal(counts.failed, 0);
  assert.equal(passed, 1);
  assert.equal(reworks, 3);
  assert.equal(tasks[0].current.id, "d");
  assert.equal(tasks[0].state.label, "已通过");
  assert.equal(tasks[0].seconds, 4);
  assert.deepEqual(
    tasks[0].attempts.map((c) => [c.id, c.tokens, c.verdict.text]),
    [
      ["a", 10, "review a"],
      ["b", 20, "review b"],
      ["c", 30, "review c"],
      ["d", 40, "review d"],
    ],
  );
  assert.equal(byId.get("c").task, tasks[0]);
  assert.equal(byId.get("other").task.number, 2);
});

test("cancelled and rejected retries supersede past successes, but do not count as passes", () => {
  const history = [request("a"), result("a"), verdict("a", true), request("b", { parentId: "a" })];
  const pending = derive(...history, result("b", { reviewId: "review" }));
  assert.equal(pending.counts.review, 1);
  assert.equal(pending.counts.done, 0);
  assert.equal(pending.passed, 0);
  assert.equal(derive(...history, result("b", { ok: false, status: "cancelled" })).counts.cancelled, 1);
  const failed = derive(...history, result("b"), verdict("b", true), { k: "verification", id: "b", passed: false });
  assert.equal(failed.counts.failed, 1);
  assert.equal(failed.passed, 0);
});

test("dependencies point to a particular attempt and stay separate from retry groups", () => {
  const { tasks, byId, retries, reworks } = derive(
    request("a"),
    result("a", { ok: false, status: "timeout" }),
    request("b", { parentId: "a" }),
    result("b"),
    request("c", { dependsOn: ["a", "b", "missing"] }),
    request("d", { dependsOn: ["b"] }),
  );
  assert.equal(tasks.length, 3);
  assert.equal(retries, 1);
  assert.equal(reworks, 0);
  assert.equal(byId.get("b").task.number, 1);
  assert.deepEqual(blockedBy(tasks[1].current, byId), ["a", "missing"]);
  assert.deepEqual(blockedBy(tasks[2].current, byId), []);
});

test("parallel siblings cannot hide a running task or a pending merge", () => {
  const history = [
    request("a"),
    result("a"),
    verdict("a", false),
    request("b", { parentId: "a" }),
    { k: "task_started", id: "b" },
    request("c", { parentId: "a" }),
    result("c"),
    verdict("c", true),
  ];
  assert.equal(derive(...history).counts.running, 1);
  assert.equal(derive(...history, result("b", { reviewId: "review" })).counts.review, 1);
});

test("a page starting in the middle of a chain preserves orphan attempts until history loads", () => {
  const page = [request("b", { parentId: "a" }), result("b"), request("c", { parentId: "b" }), request("d", { parentId: "a" })];
  const partial = derive(...page);
  assert.equal(partial.tasks.length, 1);
  assert.equal(partial.tasks[0].id, "a");
  assert.equal(partial.byId.has("a"), false);
  assert.deepEqual(
    partial.tasks[0].attempts.map((c) => c.id),
    ["b", "c", "d"],
  );
  const full = derive(request("a"), result("a"), ...page);
  assert.equal(full.tasks.length, 1);
  assert.equal(full.tasks[0].id, "a");
  assert.equal(full.tasks[0].attempts.length, 4);
});

test("legacy fix wording cannot merge independent jobs, parallel work or different turns", () => {
  const old = (id, task) => request(id, { task, queued: undefined });
  const view = derive(
    old("a", "work"),
    old("b", "fix another file"),
    result("a"),
    result("b"),
    verdict("b", false),
    old("c", "fix that issue"),
    result("c"),
    verdict("c", true),
    old("d", "unrelated job"),
    result("d", { ok: false }),
    { k: "exit" },
    old("e", "fix an unrelated issue"),
    result("e"),
  );
  assert.deepEqual(
    view.tasks.map((t) => t.attempts.map((c) => c.id)),
    [["a"], ["b", "c"], ["d"], ["e"]],
  );
});

test("overview counts actual per-agent usage once across a lead change and retries", () => {
  const events = [
    { k: "result", who: "codex", tokens: 60 },
    request("a"),
    result("a", { tokens: 10 }),
    verdict("a", false),
    request("b", { parentId: "a" }),
    result("b", { tokens: 20 }),
    verdict("b", true),
    request("c", { who: "gemini" }),
    { k: "task_started", id: "c" },
    { k: "worker_tokens", id: "c", tokens: 5 },
    { k: "result", who: "claude", tokens: 100 },
  ].map((e, i) => ({ ...e, t: 1000 * i }));
  const meta = { tokens: { claude: 100, codex: 90 } };
  const usage = (m, details) => dispatchUsage(deriveTasks(deriveCards(events)), events, m, details);
  const full = usage(meta);
  assert.equal(full.total, 195);
  assert.equal(full.members.get("codex").tokens, 90);
  assert.equal(full.members.get("codex").count, 2);
  assert.equal(full.members.get("codex").failed, 0);
  assert.equal(full.members.get("gemini").tokens, 5);
  assert.equal(usage({}).total, 195);
  const compact = usage(meta, false);
  assert.equal(compact.total, 195);
  assert.equal(compact.members.size, 0);
  assert.equal(usage({}, false).total, 195);
});

test("改派后按实际成员统计，缺失与缓存分开，不重复累计", () => {
  const events = [
    request("route", { who: "codex", selection: "初选" }),
    { k: "task_started", who: "glm", id: "route", selection: "启动前改派" },
    result("route", { who: "glm", tokens: 180, cachedTokens: 60, missingUsage: 1 }),
    { k: "result", who: "glm", tokens: 50, cachedTokens: 30 },
  ];
  const data = deriveTasks(deriveCards(events));
  assert.equal(data.tasks[0].current.who, "glm");
  assert.equal(data.tasks[0].current.selection, "启动前改派");
  const meta = { tokens: { glm: 230 }, cachedTokens: { glm: 90 }, missingUsage: { glm: 1 } };
  for (const loaded of [{}, meta]) {
    const u = dispatchUsage(data, events, loaded);
    assert.equal(u.total, 230);
    assert.equal(u.cached, 90);
    assert.equal(u.missing, 1);
    assert.equal(u.members.get("glm").cached, 90);
    assert.equal(u.members.get("glm").missing, 1);
    assert.ok(!u.members.has("codex"));
  }
});

test("the work before a page and the page give every task once, in order", () => {
  const events = [
    { k: "user" }, request("a"), { k: "task_started", id: "a" }, request("b"), result("b"), { k: "exit", code: 0 },
    { k: "user" }, { k: "text" }, result("a"), request("c", { parentId: "b" }), { k: "text" },
  ].map((e, i) => ({ ...e, seq: i + 1, t: 1000 * i }));
  const before = events.slice(0, 6).filter((e) => e.k !== "user");
  const tail = events.slice(6);
  const seqs = (loaded) => allWork(before, loaded).map((e) => e.seq);
  assert.deepEqual(seqs(tail), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.deepEqual(seqs([events[1], events[2], ...tail]), seqs(tail), "records of unfinished work on the page");
  assert.deepEqual(seqs(events), seqs(tail), "every page loaded");
  assert.equal(allWork([], tail), tail);
  const { tasks } = deriveTasks(deriveCards(allWork(before, tail)));
  assert.deepEqual(tasks.map((t) => [t.id, t.number, t.attempts.length]), [["a", 1, 1], ["b", 2, 2]]);
});

test("a long list starts with the latest tasks and keeps the open ones", () => {
  const ids = Array.from({ length: 12 }, (_, i) => "t" + (i + 1));
  const { tasks } = derive(
    request("t1"),
    ...ids.slice(1).flatMap((id) => [request(id), { k: "task_started", id }, result(id)]),
    request("again", { parentId: "t3" }), { k: "task_started", id: "again" }, result("again"),
  );
  assert.equal(tasks[0].category, "waiting");
  assert.deepEqual(recentTasks(tasks, 3).map((t) => t.id), ["t1", "t3", "t11", "t12"]);
  assert.equal(recentTasks(tasks, 12).length, 12);
});

test("已知的零和未测量在对话与成员概览中可以区分", () => {
  const events = [
    { k: "result", who: "gemini", tokens: 0 },
    { k: "result", who: "codex", missingUsage: 1 },
  ];
  const model = deriveTasks(deriveCards(events));
  const data = dispatchUsage(model, events, {});
  assert.equal(data.reported, true);
  assert.equal(data.members.get("gemini").reported, true);
  assert.equal(data.members.get("codex").reported, false);
  const none = dispatchUsage(model, [events[1]], {});
  assert.equal(none.reported, false);
  assert.equal(none.missing, 1);
  const saved = dispatchUsage(model, [], { tokens: { gemini: 0 } }, false);
  assert.equal(saved.reported, true);
});

test("文件短答和委派明细保留回执的输出量，不影响总量和缓存", () => {
  for (const field of ["claudeMode", "replyMode"]) {
    const label = turnUsageDetails({ k: "result", tokens: 240, cachedTokens: 100, outputTokens: 9, [field]: "files" });
    assert.match(label, /单文件只读/);
    assert.match(label, /其中输出 9/);
    assert.match(label, /缓存读取 100/);
  }
  const cards = derive(request("x"), result("x", { tokens: 240, cachedTokens: 100, outputTokens: 9 }));
  const c = cards.byId.get("x").card;
  assert.deepEqual([c.tokens, c.cachedTokens, c.outputTokens], [240, 100, 9]);
  assert.equal(derive(request("y"), result("y", { tokens: 50 })).byId.get("y").card.outputTokens, undefined);
});
