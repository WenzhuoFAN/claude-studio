import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { calls, finish, opts, project, settings, studio } from "./run-fixture.mjs";

const config = { ...settings, groupPresets: [{ id: "team", name: "工程", lead: "claude", members: [{ id: "codex", role: "组员" }] }] };

async function handoff(queued = false) {
  const app = studio(config);
  const { id } = await app.start("修复订单", project, "orders", { ...opts, groupId: "team" });
  const lead = calls[0];
  if (queued) await app.steer(id, "继续修好再提交", [], "queue");
  const file = lead.args[lead.args.indexOf("--mcp-config") + 1];
  const { env } = JSON.parse(fs.readFileSync(file, "utf8")).mcpServers["mao-bridge"];
  const rows = [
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
