import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { calls, finish, opts, project, settings, studio } from "./run-fixture.mjs";

const config = { ...settings, groupPresets: [{ id: "team", name: "工程", lead: "claude", members: [{ id: "codex", role: "组员" }] }] };

async function handoff(queued = false, history, signals) {
  const app = studio(config);
  const { id } = await app.start("修复订单", project, "orders", { ...opts, groupId: "team" });
  const lead = calls[0];
  if (queued) await app.steer(id, "继续修好再提交", [], "queue");
  const file = lead.args[lead.args.indexOf("--mcp-config") + 1];
  const { env } = JSON.parse(fs.readFileSync(file, "utf8")).mcpServers["mao-bridge"];
  if (signals) app.coordination = { signal: (id, reason) => signals.push({ id, reason }) };
  const rows = history ?? [
    { k: "delegate", task: "修复舍入" },
    { k: "task_started" },
    { k: "delegate_result", status: "completed", ok: true, files: ["cart.ts"] },
    { k: "verification", passed: false, status: "failed", summary: "FAIL cart" },
    { k: "rework", rework: { attempt: 2, max: 2, state: "held", reason: "已达到自动返工上限", failure: { cases: ["FAIL cart"], trace: [] } } },
  ];
  fs.writeFileSync(path.join(env.MAO_LOG_DIR, "tasks-" + env.MAO_TURN_ID + ".jsonl"),
    rows.map(row => JSON.stringify({ id: "d1000000000000001", who: "codex", ...row }) + "\n").join(""));
  lead.line({ type: "assistant", message: { content: [{ type: "text", text: "请人工核对" }] } });
  return { app, id, lead };
}

test("a queued message cannot restart a job after automatic rework is suspended", async () => {
  const { app, id, lead } = await handoff(true);
  finish(lead);
  assert.equal(calls.length, 1);
  assert.equal(app.meta(id).status, "waiting");
  assert.equal(app.events(id).findLast(e => e.k === "result").ok, false);
  assert.ok(app.events(id).some(e => e.k === "user" && e.text.includes("继续修好")));
  assert.ok(app.events(id).some(e => e.k === "notice" && e.text.includes("排队")));
});

test("a human handoff survives days and restart, respects archive, then closes on acknowledgement", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { id, lead } = await handoff();
  finish(lead);
  t.mock.timers.tick(3 * 86400_000);
  const app = studio(config);
  const inbox = () => app.listActions(undefined, id);
  const [item] = await inbox();
  assert.ok(item);
  assert.match(item.detail, /2\/2/);
  app.archive(id, true);
  assert.deepEqual(await inbox(), []);
  app.archive(id, false);
  assert.equal((await inbox()).length, 1);
  await app.handleAction(id, item.key, "resolve");
  assert.equal(app.meta(id).status, "stopped");
  assert.deepEqual(await inbox(), []);
  assert.equal(calls.length, 1);
});

test("a manual rework handoff never hides an independent stale verification in the same conversation", async () => {
  const { app, id, lead } = await handoff();
  app.push(id, { k: "verification", id: "d1000000000000002", passed: false, status: "stale", summary: "摘要已变更" });
  finish(lead);
  const items = await app.listActions(undefined, id);
  assert.equal(items.length, 2);
  assert.ok(items.some(item => item.manualHold));
  assert.ok(items.some(item => item.detail.includes("已过期")));
});

test("acknowledging a handoff while the lead finishes cannot leave an empty waiting conversation", async () => {
  const { app, id, lead } = await handoff();
  const [item] = await app.listActions(undefined, id);
  assert.equal(item.kind, "verification");
  await app.handleAction(id, item.key, "resolve");
  finish(lead);
  assert.notEqual(app.meta(id).status, "waiting");
  assert.deepEqual(await app.listActions(undefined, id), []);
  assert.equal(calls.length, 1);
});

const original = "d1000000000000001";
const repair = "d1000000000000002";
const assigned = { rootId: original, attempt: 1, max: 2, state: "assigned", failure: { cases: ["FAIL cart"], trace: [] } };
const reworked = [
  { k: "delegate", task: "修复舍入" },
  { k: "task_started" },
  { k: "delegate_result", status: "completed", ok: true, files: ["cart.ts"] },
  { k: "verification", passed: false, status: "failed", summary: "FAIL cart" },
  { k: "delegate", id: repair, task: "重新修复舍入" },
  { k: "rework", id: repair, rework: assigned },
  { k: "task_started", id: repair },
  { k: "delegate_result", id: repair, status: "completed", reviewId: "review", ok: true, files: ["cart.ts"] },
  { k: "verification", id: repair, passed: true, source: "preflight", summary: "预检通过" },
  { k: "task_review", id: repair, approved: true },
];
const verified = [
  { k: "verification", id: repair, passed: true, source: "snapshot", status: "passed", summary: "集成通过" },
  { k: "rework", id: repair, rework: { ...assigned, state: "passed" } },
];

for (const status of ["unverified", "verified", "stale"]) {
  test("repair after merge cannot finish before a current integrated verification · " + status, async () => {
    const rows = [...reworked, ...status === "unverified" ? [] : verified];
    if (status === "stale") rows.push({ k: "verification", id: repair, passed: false, status: "stale", summary: "文件已变更" });
    const { app, id, lead } = await handoff(false, rows);
    finish(lead);
    assert.equal(app.meta(id).status, status === "verified" ? "done" : "failed");
    assert.equal(app.events(id).findLast(e => e.k === "result").ok, status === "verified");
    if (status !== "verified") assert.ok(app.events(id).some(e => e.k === "notice" && /验证/.test(e.text)));
  });
}

test("a responsive worker clears the stall and only external lock waits or real stalls wake coordination", async () => {
  const signals = [];
  const { app, id, lead } = await handoff(false, [
    { k: "delegate", task: "检查依赖" },
    { k: "task_wait", waitReason: { kind: "quota", agentId: "codex", retryAt: Date.now() + 60_000 } },
    { k: "task_wait", waitReason: { kind: "files", taskId: repair } },
    { k: "task_wait", waitReason: { kind: "external_files" } },
    { k: "task_started" },
    { k: "task_wait", waitReason: { kind: "stalled", agentId: "codex", minutes: 10, since: Date.now() - 600_000, probe: "alive" } },
    { k: "task_responsive" },
  ], signals);
  assert.deepEqual(signals, [{ id, reason: "conflict" }, { id, reason: "stall" }]);
  assert.equal(app.active.get(id).pendingEvents.get(original).some(e => e.k === "task_wait"), false);
  assert.equal((await app.listActions(undefined, id)).some(a => a.kind === "stall"), false);
  finish(lead);
});

for (const kind of ["approval", "question"]) for (const during of [false, true]) {
  test("resolving a rework hold preserves an independent " + kind + (during ? " before exit" : " after exit"), async () => {
    const { app, id, lead } = await handoff();
    const name = kind === "approval" ? "Bash" : "AskUserQuestion";
    app.pushExternal(id, { k: "tool", id: "ask", name, summary: "需要人工确认" });
    if (kind === "approval") app.pushExternal(id, { k: "tool_result", id: "ask", isError: true, preview: "requires approval" });
    if (!during) finish(lead);
    const inbox = () => app.listActions(undefined, id);
    const items = await inbox();
    const hold = items.find(a => a.manualHold);
    const decision = items.find(a => a.kind === kind);
    assert.ok(hold && decision);
    await app.handleAction(id, hold.key, "resolve");
    if (during) finish(lead);
    assert.equal(app.meta(id).status, "waiting");
    assert.deepEqual((await inbox()).map(a => a.key), [decision.key]);
    await app.handleAction(id, decision.key, "resolve");
    assert.deepEqual(await inbox(), []);
    assert.equal(app.meta(id).status, "stopped");
    assert.equal(calls.length, 1);
  });
}
