import { test } from "node:test";
import assert from "node:assert/strict";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { ActionIndex, filterActions } from "../src/shared/actions.ts";
import { calls, finish, opts, project, studio } from "./run-fixture.mjs";

const meta = { id: "thread", title: "原对话", status: "done", projectId: "p", startedAt: 1 };

test("archive replays old resolution events and preserves separate occurrences of the same question key", () => {
  const index = new ActionIndex();
  const accept = (seq, event) => index.accept({ ...event, seq, t: seq * 1000 });
  accept(1, { k: "text", text: "保留第一版？" });
  accept(2, { k: "exit", code: 0 });
  accept(3, { k: "action_resolved", key: "question:lead" });
  accept(3, { k: "action_resolved", key: "question:lead" });
  accept(4, { k: "user", text: "继续检查" });
  accept(5, { k: "text", text: "要检查第二版吗？" });
  accept(6, { k: "exit", code: 0 });
  assert.deepEqual(index.list(meta).map(a => a.title), ["要检查第二版吗？"]);
  accept(7, { k: "action_resolved", key: "question:lead", decision: "resolve" });
  assert.deepEqual(index.list(meta), []);
  const records = index.archived(meta);
  assert.equal(new Set(records.map(a => a.key)).size, 2);
  assert.deepEqual(filterActions(records, { sort: "newest" }).map(a => [a.title, a.seq, a.archivedAt]), [
    ["要检查第二版吗？", 5, 7000], ["保留第一版？", 1, 3000],
  ]);
});

test("archive keeps handled items only and sorts by resolution time without hiding fresh verification failures", () => {
  const index = new ActionIndex();
  let seq = 0;
  const push = event => index.accept({ ...event, seq: ++seq, t: seq * 10 });
  push({ k: "delegate", id: "a", who: "codex", task: "测试界面" });
  push({ k: "verification", id: "a", status: "stale", passed: false, summary: "A.ts 已修改" });
  push({ k: "tool", name: "Bash", id: "cmd", description: "迁移本地数据", cmd: "should not be copied" });
  push({ k: "tool_result", id: "cmd", isError: true, preview: "permission denied" });
  push({ k: "action_resolved", key: "approval:cmd", decision: "resolve" });
  push({ k: "action_resolved", key: "verification:a", decision: "resolve" });
  push({ k: "verification", id: "a", status: "stale", passed: false, summary: "B.ts 已修改" });
  push({ k: "tool", name: "AskUserQuestion", id: "answered", summary: "已回复的问题" });
  push({ k: "user", text: "确认" });
  push({ k: "attention", id: "dialog", title: "桌面操作", open: true });
  push({ k: "attention", id: "dialog", open: false });
  push({ k: "action_resolved", key: "unrelated", decision: "resolve" });
  const records = index.archived(meta);
  assert.deepEqual(filterActions(records, { sort: "newest" }).map(a => a.kind), ["verification", "approval"]);
  assert.deepEqual(filterActions(records, { sort: "oldest" }).map(a => a.kind), ["approval", "verification"]);
  assert.equal(filterActions(records, { kind: "verification", projectId: "p" })[0].seq, 1);
  assert.match(records.find(a => a.kind === "verification").detail, /A.ts/);
  assert.doesNotMatch(JSON.stringify(records), /should not be copied/);
  assert.deepEqual(index.list(meta).map(a => a.detail), ["验证已过期 · B.ts 已修改"]);
});

test("a resolved failed conversation with no task still has a single archived entry", () => {
  const index = new ActionIndex(), failed = { ...meta, status: "failed" };
  index.accept({ seq: 1, t: 10, k: "exit", code: 1 });
  const [item] = index.list(failed);
  index.accept({ seq: 2, t: 20, k: "action_resolved", key: item.key, decision: "resolve" });
  assert.deepEqual(index.list(failed), []);
  assert.deepEqual(index.archived(failed).map(a => [a.kind, a.title, a.seq, a.archivedAt]), [["failed", meta.title, 1, 20]]);
});

test("marking handled archives the item across restarts without archiving its thread or bypassing blockers", async () => {
  const r = studio(), m = await r.start("检查导航", project, "archive-test", opts);
  r.pushExternal(m.id, { k: "tool", id: "ask", name: "AskUserQuestion", summary: "是否继续？" });
  r.pushExternal(m.id, { k: "delegate", id: "a", who: "codex", task: "完成测试" });
  r.pushExternal(m.id, { k: "task_wait", id: "b", waitReason: { kind: "verification", taskId: "a" } });
  const visible = new Set([m.projectId]);
  const [question] = (await r.listActions(visible)).filter(a => a.kind === "question");
  await assert.rejects(r.handleAction(m.id, "verification:a", "resolve"), /原对话/);
  await r.handleAction(m.id, question.key, "resolve");
  assert.equal(r.meta(m.id).archivedAt, undefined);
  assert.equal(r.meta(m.id).status, "running");
  assert.deepEqual((await r.listActions(visible)).map(a => a.kind), ["verification"]);
  const live = await r.listActions(visible, undefined, "archived");
  assert.equal(live.length, 1);
  assert.equal(live[0].title, "是否继续？");
  assert.equal(live[0].seq, question.seq);
  assert.ok(live[0].archivedAt >= question.since);
  await assert.rejects(r.handleAction(m.id, live[0].key, "resolve"), /已处理/);
  finish(calls.at(-1));
  const restarted = studio();
  assert.deepEqual(await restarted.listActions(visible, undefined, "archived"), live);
  assert.deepEqual(await restarted.listActions(new Set(["other"]), undefined, "archived"), []);
  assert.deepEqual(await restarted.listActions(visible), []);
});


const day = 24 * 60 * 60 * 1000;
function history(...events) {
  const index = new ActionIndex();
  events.forEach((e, i) => index.accept({ seq: i + 1, t: (i + 1) * 10, ...e }));
  return index;
}

test("pending ignores historical errors and inferred questions on closed, stopped or archived conversations", () => {
  const index = history(
    { k: "delegate", id: "x", task: "已经修复的改动", who: "codex" },
    { k: "delegate_result", id: "x", ok: false, status: "failed", error: "临时失败" },
    { k: "verification", id: "x", status: "stale", summary: "旧内容" },
    { k: "tool", id: "cmd", name: "Bash", summary: "过去的请求" },
    { k: "tool_result", id: "cmd", isError: true, preview: "permission denied" },
    { k: "text", text: "已经做好了。还要我做些什么吗？" },
    { k: "result", text: "请确认一下运行效果。", ok: true },
    { k: "exit", code: 0 },
  );
  for (const m of [meta, { ...meta, status: "stopped" }, { ...meta, status: "failed", archivedAt: 90 }])
    assert.deepEqual(index.pending(m, 100), []);
  assert.deepEqual(index.archived(meta), []);
  index.accept({ k: "user", text: "另一个需求", seq: 9, t: 100 });
  assert.deepEqual(index.pending({ ...meta, status: "running" }, 105), []);
  index.accept({ k: "exit", code: 1, seq: 10, t: 110 });
  const recent = index.pending({ ...meta, status: "failed", endedAt: 110 }, 120);
  assert.deepEqual(recent.map(a => a.key), ["run:10"]);
});

test("ordinary errors expire at 24 hours, preserving actual active blockers, decisions and recoveries", () => {
  const run = { ...meta, status: "running" };
  const failed = { ...meta, status: "failed", endedAt: 20 };
  const index = history({ k: "exit", code: 1 });
  assert.equal(index.pending(failed, day + 19)[0].expiresAt, day + 20);
  assert.deepEqual(index.pending(failed, day + 20), []);
  assert.deepEqual(index.archived(failed), []);
  const alive = history(
    { k: "delegate", id: "x", task: "验证", who: "codex" },
    { k: "delegate_result", id: "x", ok: false, status: "failed", error: "重试" },
    { k: "task_wait", id: "y", waitReason: { kind: "verification", taskId: "x" } },
    { k: "tool", id: "input", name: "AskUserQuestion", summary: "确认范围" },
    { k: "attention", id: "confirm", title: "确认高风险操作", open: true },
    { k: "task_interrupted", id: "z", task: "中断任务", at: 42, reason: "进程中断" },
  );
  assert.deepEqual(alive.pending(run, day * 7).map(a => a.kind).sort(), ["approval", "failed", "interrupted", "question"]);
  assert.deepEqual(alive.pending(meta, day * 7).map(a => a.kind), ["interrupted"]);
  alive.accept({ seq: 7, t: day * 7, k: "task_started", id: "y" });
  assert.deepEqual(alive.pending(run, day * 7).map(a => a.kind).sort(), ["approval", "interrupted", "question"]);
});

test("finished threads and old errors do not affect global counts, including after cold replay", async () => {
  const r = studio(), m = await r.start("收尾", project, "finished", opts);
  r.pushExternal(m.id, { k: "delegate_result", id: "bad", ok: false, error: "已修正" });
  r.pushExternal(m.id, { k: "text", text: "需要我进一步解释吗？" });
  finish(calls.at(-1), { type: "result", subtype: "success", is_error: false, result: "还要别的吗？" });
  const visible = new Set(["finished"]);
  assert.equal(r.meta(m.id).status, "done");
  assert.deepEqual(await r.listActions(visible), []);
  assert.deepEqual(await studio().listActions(visible), []);
  const dead = await r.start("重试", project, "finished", opts);
  calls.at(-1).close(1);
  assert.equal((await r.listActions(visible)).length, 1);
  r.archive(dead.id, true);
  assert.deepEqual(await r.listActions(visible), []);
  r.archive(dead.id, false);
  assert.equal((await r.listActions(visible)).length, 1);
  await r.send(dead.id, "再试一次");
  finish(calls.at(-1));
  assert.deepEqual(await studio().listActions(visible), []);
});

test("a previous denial cannot mask the last failed turn or remove a newer failure on resolution", () => {
  const index = history(
    { k: "tool", name: "Bash", id: "old", summary: "审核命令" },
    { k: "tool_result", id: "old", preview: "requires approval", isError: true },
    { k: "exit", code: 1 },
  );
  const failed = { ...meta, status: "failed", endedAt: 30 };
  assert.deepEqual(index.pending(failed, 40).map(a => a.key), ["run:3"]);
  index.accept({ k: "action_resolved", key: "approval:old", decision: "resolve", seq: 4, t: 41 });
  assert.deepEqual(index.pending(failed, 50).map(a => a.key), ["run:3"]);
  index.accept({ k: "action_resolved", key: "run:3", decision: "resolve", seq: 5, t: 51 });
  assert.deepEqual(index.pending(failed, 60), []);
  assert.deepEqual(index.archived(failed).map(a => a.kind), ["approval", "failed"]);
});

test("an approval that redirects the lead is archived even when the next turn starts first", async () => {
  const r = studio(), m = await r.start("检查改动", project, "permission", opts);
  const visible = new Set(["permission"]);
  r.pushExternal(m.id, { k: "tool", name: "Bash", id: "cmd", summary: "执行构建" });
  r.pushExternal(m.id, { k: "tool_result", id: "cmd", preview: "requires approval", isError: true });
  const [approval] = await r.listActions(visible);
  finish(calls.at(-1));
  await r.send(m.id, "[权限] 已允许运行这条命令");
  assert.deepEqual(await r.listActions(visible), []);
  await r.handleAction(m.id, approval.key, "resolve");
  await assert.rejects(r.handleAction(m.id, approval.key, "resolve"), /已处理/);
  finish(calls.at(-1));
  const saved = await studio().listActions(visible, undefined, "archived");
  assert.deepEqual(saved.map(a => [a.kind, a.title, a.seq]), [["approval", "执行构建", approval.seq]]);
});

test("a retry or a successful result supersedes an old failure while active stale verification remains actionable", () => {
  const index = history(
    { k: "delegate", id: "task", task: "接口测试", who: "codex" },
    { k: "delegate_result", id: "task", ok: false, error: "错误" },
    { k: "delegate_result", id: "task", ok: true },
    { k: "verification", id: "task", passed: false, status: "stale", summary: "新写入" },
  );
  const live = { ...meta, status: "running" };
  assert.deepEqual(index.pending(live, 50).map(a => a.kind), ["verification"]);
  assert.deepEqual(index.pending(live, day * 3).map(a => a.kind), ["verification"]);
  index.accept({ k: "verification", id: "task", passed: true, status: "passed", t: day * 3 + 10, seq: 5 });
  assert.deepEqual(index.pending(live, day * 3 + 20), []);
});

test("the badge does not read or cache finished history before the archive opens", async () => {
  const r = studio(), m = await r.start("已完成的历史", project, "lazy-history", opts);
  r.pushExternal(m.id, { k: "tool", id: "permission", name: "Bash", cmd: "private-arguments", summary: "private-arguments" });
  r.pushExternal(m.id, { k: "tool_result", id: "permission", preview: "requires approval", isError: true });
  await r.handleAction(m.id, "approval:permission", "resolve");
  finish(calls.at(-1));
  const cold = studio(), visible = new Set(["lazy-history"]);
  const log = join(r.runDir(m.id), "events.jsonl");
  // The old volume becomes available only when the user views history.
  renameSync(log, log + ".offline");
  try { assert.deepEqual(await cold.listActions(visible), []); }
  finally { renameSync(log + ".offline", log); }
  const records = await cold.listActions(visible, undefined, "archived");
  assert.equal(records.length, 1);
  assert.doesNotMatch(JSON.stringify(records), /private-arguments/);
});
