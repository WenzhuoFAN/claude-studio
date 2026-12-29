import test from "node:test";
import assert from "node:assert/strict";
import * as actions from "../src/shared/actions.ts";
import { deriveCards, taskState, waitReasonText } from "../src/renderer/src/derive.ts";

const meta = { id: "r", projectId: "p", title: "thread", status: "running", startedAt: 10 };
function fixture() {
  const events = [];
  const index = new actions.ActionIndex();
  const add = (k, fields) => {
    const e = { seq: events.length + 1, t: events.length * 1000, id: "a", who: "codex", k, ...fields };
    index.accept(e);
    events.push(e);
  };
  add("delegate", { task: "fix" });
  add("task_started");
  return { add, index, events };
}
test("a confirmed stall and three downstream waits make one root alert until output resumes", () => {
  const { index, add, events } = fixture();
  const waitReason = { kind: "stalled", agentId: "codex", minutes: 4, since: 1000, probe: "alive" };
  add("task_wait", { waitReason });
  add("task_wait", { waitReason });
  for (let i = 0; i < 3; i++) add("task_wait", { id: "job" + i, waitReason: { kind: "dependency", taskId: "a" } });
  const items = index.list(meta);
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "stall");
  assert.equal(items[0].blocked, 3);
  assert.equal(items[0].waitReason.kind, "stalled");
  const [card] = deriveCards(events);
  assert.match(waitReasonText(card.waitReason), /4 分钟.*停滞/);
  add("task_responsive");
  assert.deepEqual(index.list(meta), []);
  assert.equal(deriveCards(events)[0].waitReason, undefined);
});

test("rework handoff remains actionable through exit, without three duplicate verification cards", () => {
  const { index, add, events } = fixture();
  add("delegate_result", { ok: true, files: ["a.ts"] });
  add("verification", { status: "failed", passed: false, summary: "bad" });
  const rework = { state: "held", attempt: 2, max: 2, reason: "人工核对", failure: { cases: ["FAIL cart"], trace: [] } };
  add("rework", { rework });
  for (let i = 0; i < 3; i++) add("task_wait", { id: "job" + i, waitReason: { kind: "verification", taskId: "a" } });
  const items = index.list(meta);
  assert.equal(items.length, 1);
  assert.equal(items[0].blocked, 3);
  assert.match(items[0].detail, /2\/2.*人工.*cart/);
  assert.equal(taskState(deriveCards(events)[0]).label, "挂起待处理");
  add("exit", { code: 1 });
  assert.equal(index.list({ ...meta, status: "failed" }).length, 1);
  add("verification", { passed: true, status: "passed", summary: "fixed" });
  add("rework", { rework: { ...rework, state: "passed" } });
  assert.equal(index.list(meta).length, 0);
});

test("project and cause time window coalesces repeated notices but preserves individual actions and unrelated projects", () => {
  const item = { kind: "conflict", runId: "r1", projectId: "p1", key: "conflict:1", since: 100,
    blocked: 0, waitReason: { kind: "external_files", holder: { taskId: "up", runId: "source", paths: ["a.ts"] } } };
  const items = [item, { ...item, key: "conflict:2", runId: "r2", since: 3000 }, { ...item, projectId: "p2" }, { ...item, since: 300_000 }];
  const combined = actions.coalesceActions(items);
  assert.equal(combined.length, 3);
  assert.equal(combined[0].related[0].runId, "r2");
  assert.equal(combined[0].blocked, 1);
  assert.equal(actions.coalesceActions(items.slice(1))[0].related, undefined);
  const gate = new actions.NoticeGate();
  assert.ok(gate.allow("p1", "verification:one", 200));
  assert.ok(!gate.allow("p1", "verification:one", 2200));
  assert.ok(gate.allow("p2", "verification:one", 2200));
  assert.ok(gate.allow("p1", "verification:two", 2200));
  assert.ok(gate.allow("p1", "verification:one", 300_000));
});

test("a conflict and a crash inheriting the same lease wait remain separately actionable even when out of order", () => {
  const item = { kind: "conflict", projectId: "p", waitReason: { kind: "external_files",
    holder: { taskId: "writer", runId: "owner", paths: ["view.ts"] } }, blocked: 0, key: "same" };
  const rows = [6000, 301000, 8000, 302000, 6001].map((since, i) => ({ ...item, since, runId: String(i),
    kind: i === 4 ? "interrupted" : item.kind }));
  const combined = actions.coalesceActions(rows);
  assert.equal(combined.length, 3);
  assert.deepEqual(combined.filter(a => a.kind === "conflict").map(a => a.related?.length), [1, 1]);
  assert.equal(combined.find(a => a.kind === "interrupted")?.runId, "4");
});

test("parked descendants remain visible in the alert count without disabling manual acknowledgement", () => {
  const { index, add } = fixture();
  add("rework", { rework: { state: "held", attempt: 2, max: 2, reason: "上限", failure: { cases: [], trace: [] } } });
  for (let i = 0; i < 3; i++) {
    const id = "x" + i;
    add("task_wait", { id, waitReason: { kind: "verification", taskId: "a" } });
    add("task_suspended", { id, cause: "a" });
  }
  add("exit", { code: 0 });
  const [item] = index.list({ ...meta, status: "waiting" });
  assert.equal(item.blocked, 0);
  assert.equal(actions.affectedTasks(item), 3);
  add("action_resolved", { key: item.key, decision: "resolve" });
  assert.deepEqual(index.list({ ...meta, status: "stopped" }), []);
});

test("new alerts in a thread do not repeat older unrelated root causes after the mute window", () => {
  const batch = new actions.NoticeBatch();
  const row = (runId, key) => ({ runId, key });
  assert.ok(batch.add("r", { k: "task_wait", id: "child", waitReason: { kind: "verification", taskId: "parent" } }));
  assert.ok(batch.has(row("r", "verification:parent")));
  assert.ok(!batch.has(row("r", "verification:other")));
  assert.ok(!batch.has(row("s", "verification:parent")));
  assert.ok(!batch.has(row("r", "stall:parent")));
  assert.ok(!batch.add("r", { k: "verification", id: "pre", passed: false, source: "preflight" }));
  assert.ok(!batch.add("r", { k: "verification", id: "ok", passed: true }));
  assert.ok(batch.add("s", { k: "task_wait", id: "lock", waitReason: { kind: "external_files" } }));
  assert.ok(batch.has({ ...row("r", "conflict:a"), related: [row("s", "conflict:lock")] }));
  assert.ok(batch.add("r", { k: "rework", id: "x", rework: { state: "held" } }));
  assert.ok(batch.has(row("r", "verification:x")));
  assert.ok(batch.add("r", { k: "task_wait", id: "paused", waitReason: { kind: "stalled" } }));
  assert.ok(batch.has(row("r", "stall:paused")));
});

test("a future quota reset shows the calendar day when the plan crosses midnight", t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 20, 21, 20).getTime() });
  const reason = { kind: "quota_resume", agentId: "claude", retryAt: new Date(2026, 11, 20, 23, 10).getTime() };
  assert.match(waitReasonText(reason), /预计 23:10 自动续做/);
  assert.match(waitReasonText({ ...reason, retryAt: new Date(2026, 11, 22, 1, 5).getTime() }), /12月22日 01:05 自动续做/);
});

test("a repair supersedes earlier verification waits without losing the successor review", () => {
  const { index, add } = fixture();
  add("verification", { status: "failed", passed: false, summary: "bad" });
  add("task_wait", { id: "b", waitReason: { kind: "verification", taskId: "a" } });
  add("delegate", { id: "fix", task: "repair", parentId: "a" });
  add("rework", { id: "fix", rework: { rootId: "a", state: "assigned", attempt: 1, max: 2 } });
  assert.deepEqual(index.list(meta), []);
  add("delegate_result", { id: "fix", ok: true, files: ["file.ts"], reviewId: "rev" });
  assert.deepEqual(index.list(meta).map(a => [a.kind, a.taskId]), [["review", "fix"]]);
});
