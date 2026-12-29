import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { agents, calls, fail, finish, opts, project, settings, stageBlob, studio } from "./run-fixture.mjs";

const result = { type: "result", subtype: "success", is_error: false, result: "完成" };
const replay = (child, index) => child.line({ ...JSON.parse(child.input.trim().split("\n")[index]), isReplay: true });

async function startWithSteering(t, messages = ["补充要求"]) {
  const app = studio();
  const { id } = await app.start("初始请求", project, "p", opts);
  const child = calls[0];
  replay(child, 0);
  for (const message of messages) await app.steer(id, message, [], "steer");
  await setImmediate(); // Let the serialized input writes finish before the first result.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  child.line(result);
  return { app, id, child };
}

for (const late of [false, true]) {
  test(`Claude steering acknowledged ${late ? "after" : "before"} stdin closes stays in the original process`, async (t) => {
    const { app, id, child } = await startWithSteering(t);
    t.mock.timers.tick(late ? 20_001 : 1_000);
    assert.equal(child.stdin.writableEnded, late);
    replay(child, 1);
    finish(child);
    assert.equal(calls.length, 1);
    assert.equal(app.meta(id).status, "done");
    const events = app.events(id);
    const live = events.find((e) => e.k === "user" && e.steer === "live");
    assert.deepEqual(events.filter((e) => e.k === "steer_ack").map((e) => e.sid), [live.sid]);
  });
}

test("an unread steer is delivered once, before messages queued after stdin closes", async (t) => {
  const { app, id, child } = await startWithSteering(t);
  t.mock.timers.tick(20_001);
  await app.steer(id, "后续要求", [], "queue");
  child.close();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].input.match(/补充要求|后续要求/g), ["补充要求", "后续要求"]);
  finish(calls[1]);
  assert.equal(calls.length, 2);
  assert.equal(app.meta(id).status, "done");
});

test("a late replay removes only the acknowledged steer from the next turn", async (t) => {
  const { app, id, child } = await startWithSteering(t, ["已经收到", "仍未收到"]);
  await app.steer(id, "排队消息", [], "queue");
  t.mock.timers.tick(20_001);
  replay(child, 1);
  finish(child);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].input.match(/已经收到|仍未收到|排队消息/g), ["仍未收到", "排队消息"]);
  finish(calls[1]);
  assert.equal(calls.length, 2);
});

test("stopping Claude discards unread steering and queued follow-ups", async (t) => {
  const { app, id, child } = await startWithSteering(t);
  await app.steer(id, "排队消息", [], "queue");
  t.mock.timers.tick(20_001);
  app.stop(id);
  child.close();
  assert.equal(calls.length, 1);
  assert.equal(app.meta(id).status, "stopped");
  assert.equal(app.events(id).some((e) => e.k === "steer_ack"), false);
});

function quotaHandoff(child) {
  finish(child, { ...fail, result: "quota exceeded" });
  const next = calls[1];
  assert.equal(next.command, "fake-codex");
  next.line({ type: "item.completed", item: { type: "agent_message", text: "接手完成" } });
  finish(next, { type: "turn.completed" });
  return next.input;
}

test("a quota handoff after a successful Claude result skips the completed request", async (t) => {
  const { child } = await startWithSteering(t);
  replay(child, 1);
  const input = quotaHandoff(child);
  assert.match(input, /补充要求/);
  assert.doesNotMatch(input, /初始请求/);
});

test("handoff retains pending requests and their attachments across a successful result in the same process", async () => {
  const app = studio();
  const attach = async (name) => (await stageBlob(name, "text/plain", Buffer.from("fixture"))).files;
  const { id } = await app.start("旧任务", project, "p", opts, await attach("old.txt"));
  const child = calls[0];
  replay(child, 0);
  await app.steer(id, "继续分析", await attach("live.txt"), "steer");
  await app.steer(id, "稍后核对", await attach("queued.txt"), "queue");
  child.line(result);
  replay(child, 1);
  await app.steer(id, "最后总结", [], "queue");
  const input = quotaHandoff(child);
  assert.match(input, /继续分析[\s\S]+稍后核对[\s\S]+最后总结/);
  assert.match(input, /live\.txt/);
  assert.match(input, /queued\.txt/);
  assert.doesNotMatch(input, /旧任务|old\.txt/);
});

for (const earlierFailure of [false, true]) {
  test(`a quota handoff keeps the original request when Claude ${earlierFailure ? "previously failed" : "had no earlier result"}`, async () => {
    const app = studio();
    const { id } = await app.start("未完成的任务", project, "p", opts);
    const child = calls[0];
    replay(child, 0);
    await app.steer(id, "补充要求", [], "steer");
    await setImmediate();
    if (earlierFailure) child.line(fail);
    replay(child, 1);
    assert.match(quotaHandoff(child), /未完成的任务[\s\S]+补充要求/);
  });
}

test("consecutive quota handoffs preserve the unfinished task and each queued follow-up once", async () => {
  const third = { id: "third", name: "第三组", lead: "deepseek", members: [] };
  const app = studio({ ...settings, groupPresets: [...settings.groupPresets, third] },
    [...agents, { id: "deepseek", builtin: "deepseek", name: "DeepSeek", type: "builtin", enabled: true }]);
  const { id } = await app.start("已完成的旧任务", project, "p", opts);
  finish(calls[0]);
  await app.send(id, "请修复报错");
  await app.steer(id, "保留兼容", [], "queue");
  finish(calls[1], { ...fail, result: "quota exceeded" });
  const second = calls[2];
  assert.equal(second.command, "fake-codex");
  await app.steer(id, "补充测试", [], "queue");
  second.stderr.write("quota exceeded");
  second.close(1);
  const last = calls[3];
  assert.equal(last.args.at(-1), "--lead");
  const request = last.input.split("[当前用户请求]").at(-1);
  assert.deepEqual(request.match(/已完成的旧任务|请修复报错|保留兼容|补充测试/g), ["请修复报错", "保留兼容", "补充测试"]);
  finish(last, { type: "answer", text: "完成" });
});

test("a quota handoff goes to the group immediately below the selected user preset", async () => {
  const third = { id: "third", name: "第三组", lead: "deepseek", members: [] };
  const selected = { id: "selected", name: "当前组", lead: "claude", members: [] };
  const app = studio({ ...settings, groupPresets: [...settings.groupPresets, selected, third] },
    [...agents, { id: "deepseek", builtin: "deepseek", name: "DeepSeek", type: "builtin", enabled: true }]);
  const { id } = await app.start("修复报错", project, "p", { ...opts, groupId: selected.id });
  finish(calls[0], { ...fail, result: "quota exceeded" });
  assert.equal(calls[1].args.at(-1), "--lead", "The preset above the selected group took over");
  assert.equal(app.meta(id).options.groupId, "third");
  finish(calls[1], { type: "answer", text: "完成" });
});
