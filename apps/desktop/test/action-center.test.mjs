import { test } from "node:test";
import assert from "node:assert/strict";
import { ActionIndex, filterActions } from "../src/shared/actions.ts";

function stream(name, projectId) {
  const index = new ActionIndex();
  let seq = 0;
  const push = (event) => index.accept({ ...event, seq: ++seq, t: seq * 1000 });
  const list = (status = "running") => index.list({ id: name, projectId, title: name + "对话", status, startedAt: 100 });
  const submit = (id, options = {}) => push({ k: "delegate", id, task: "处理 " + id, who: "codex", queued: true, ...options });
  return { push, list, submit };
}

test("Phase 2 global inbox merges project reviews, ranks blockers, filters and resolves live", () => {
  const a = stream("one", "p1"), b = stream("two", "p2");
  a.submit("A");
  a.push({ k: "delegate_result", id: "A", reviewId: "r", ok: true, files: ["~ A.ts", "~ B.ts"] });
  a.push({ k: "task_review_progress", id: "A", fileReviews: [
    { path: "A.ts", status: "approved_written" }, { path: "B.ts", status: "pending" },
  ] });
  a.submit("C", { dependsOn: ["A"] });
  a.push({ k: "task_wait", id: "C", waitReason: { kind: "approval", taskId: "A" } });
  b.submit("B");
  b.push({ k: "delegate_result", id: "B", ok: false, status: "failed", error: "网络中断" });
  const all = () => [...b.list(), ...a.list()];
  const inbox = filterActions(all(), {});
  assert.equal(inbox.length, 2);
  assert.equal(inbox[0].kind, "review");
  assert.equal(inbox[0].since, 2000);
  assert.equal(inbox[0].blocked, 1);
  assert.equal(inbox[0].taskId, "A");
  assert.equal(inbox[0].runId, "one");
  assert.equal(inbox[0].waitReason.kind, "approval");
  assert.match(inbox[0].detail, /已写入 1.*待审 1/);
  assert.equal(filterActions(all(), { projectId: "p2" })[0].kind, "failed");
  assert.equal(filterActions(all(), { projectId: "p2", kind: "review" }).length, 0);
  a.push({ k: "task_review", id: "A", approved: true });
  a.push({ k: "task_wait", id: "C", waitReason: { kind: "verification", taskId: "A" } });
  assert.equal(a.list()[0].kind, "verification");
  a.push({ k: "verification", id: "A", passed: true, source: "preflight" });
  assert.equal(a.list().length, 1);
  a.push({ k: "verification", id: "A", status: "stale", passed: false, summary: "文件已更改" });
  assert.equal(a.list().length, 1);
  assert.equal(a.list()[0].blocked, 1);
  a.push({ k: "verification", id: "A", passed: true, status: "passed" });
  a.push({ k: "task_started", id: "C" });
  b.submit("D", { parentId: "B" });
  assert.deepEqual(all(), []);
});

test("Phase 2 questions and approvals are scoped, clear on response, and do not reappear on replay", () => {
  const a = stream("one", "p"), b = stream("two", "p");
  a.push({ k: "tool", id: "permission", name: "Bash", cmd: "npm install", summary: "install" });
  a.push({ k: "tool_result", id: "permission", isError: true, preview: "requires approval" });
  b.push({ k: "tool", id: "input", name: "AskUserQuestion", summary: "要选择哪个方案？" });
  assert.equal(a.list()[0].kind, "approval");
  assert.equal(b.list()[0].kind, "question");
  assert.equal(a.list()[0].toolId, "permission");
  a.push({ k: "action_resolved", key: a.list()[0].key });
  b.push({ k: "tool_result", id: "input", isError: false, preview: "选第一项" });
  assert.deepEqual([...a.list(), ...b.list()], []);
  b.push({ k: "text", text: "请确认是否切换到测试环境？" });
  b.push({ k: "exit", stopped: false, code: 0 });
  assert.equal(b.list("done")[0].kind, "question");
  b.push({ k: "user", text: "确认" });
  b.push({ k: "attention", id: "dialog", title: "桌面操作需要授权", open: true });
  assert.equal(b.list()[0].kind, "approval");
  b.push({ k: "attention", id: "dialog", open: false });
  assert.deepEqual(b.list(), []);
});

test("a project instruction never answers a question or approves a command", () => {
  const thread = stream("worker", "project");
  const instruction = { k: "user", text: "确认，继续执行", projectFrom: { id: "supervisor", title: "进度核对" } };
  thread.push({ k: "tool", id: "cmd", name: "Bash", summary: "安装" });
  thread.push({ k: "tool_result", id: "cmd", isError: true, preview: "requires approval" });
  thread.push({ k: "tool", id: "ask", name: "AskUserQuestion", summary: "是否安装？" });
  const pending = thread.list();
  assert.deepEqual(pending.map(a => a.key), ["approval:cmd", "question:ask"]);
  thread.push({ ...instruction, steer: "live", sid: "live" });
  thread.push({ k: "steer_ack", sid: "live" });
  thread.push({ ...instruction, steer: "queued", sid: "queued" });
  assert.deepEqual(thread.list(), pending);
  thread.push({ k: "exit", stopped: false, code: 0 });
  thread.push(instruction);
  assert.deepEqual(thread.list(), pending);
  thread.push({ k: "user", text: "不用安装" });
  assert.deepEqual(thread.list(), []);
});

test("Phase 2 concurrent file contention is actionable and cancellation removes the card", () => {
  const a = stream("one", "p");
  a.submit("A");
  const holder = { taskId: "x", leader: "claude", runId: "other", paths: ["src/A.ts"] };
  a.push({ k: "task_wait", id: "A", waitReason: { kind: "external_files", holder } });
  assert.equal(a.list()[0].kind, "conflict");
  assert.deepEqual(a.list()[0].waitReason.holder, holder);
  a.push({ k: "delegate_result", id: "A", ok: false, status: "cancelled" });
  assert.deepEqual(a.list(), []);
});

test("Phase 2 passing a fresh check clears the verification even while a dependent prepares", () => {
  const a = stream("p", "project");
  a.submit("foundation");
  a.submit("fix", { parentId: "foundation" });
  a.submit("other");
  a.submit("consumer", { dependsOn: ["other"] });
  a.push({ k: "task_wait", id: "consumer", waitReason: { kind: "verification", taskId: "other" } });
  assert.equal(a.list()[0].taskNumber, 2);
  a.push({ k: "verification", id: "other", status: "passed", passed: true });
  assert.deepEqual(a.list(), []);
});

test("Phase 2 approval actions resolve individually and interrupted reviews preserve partial writes", () => {
  const a = stream("one", "p");
  for (const id of ["a", "b"]) {
    a.push({ k: "tool", id, name: "Bash", cmd: "test-" + id });
    a.push({ k: "tool_result", id, isError: true, preview: "permission denied" });
  }
  a.push({ k: "user", text: "[权限] 已允许 test-a" });
  a.push({ k: "action_resolved", key: "approval:a" });
  assert.deepEqual(a.list().map(e => e.toolId), ["b"]);
  a.push({ k: "action_resolved", key: "approval:b" });
  a.submit("A");
  a.push({ k: "task_interrupted", id: "A", task: "继续", at: 12, reason: "中断", fileReviews: [
    { path: "A.ts", status: "approved_written" }, { path: "B.ts", status: "pending" },
  ] });
  assert.match(a.list()[0].detail, /已写入 1/);
  a.submit("next", { recoveryOf: "A" });
  assert.deepEqual(a.list(), []);
});

test("Phase 2 waiting on a crashed verifier is attached to its recovery, never a second synthetic item", () => {
  const a = stream("one", "p");
  a.submit("A");
  a.submit("B");
  a.push({ k: "task_wait", id: "B", waitReason: { kind: "verification", taskId: "A" } });
  a.push({ k: "task_interrupted", id: "A", task: "集成验证", at: 12, reason: "中断" });
  assert.equal(a.list().length, 1);
  assert.equal(a.list()[0].blocked, 1);
  assert.equal(a.list()[0].kind, "interrupted");
});
