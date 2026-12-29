import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { setImmediate } from "node:timers/promises";
import { calls, fail, finish, opts, project, settings, studio } from "./run-fixture.mjs";

function caller(app, child) {
  const arg = name => child.args[child.args.indexOf(name) + 1];
  const { env } = JSON.parse(fs.readFileSync(arg("--mcp-config"), "utf8")).mcpServers["mao-bridge"];
  const identity = { runId: env.MAO_CONVERSATION_ID, turnId: env.MAO_TURN_ID, agentId: env.MAO_LEAD, token: env.MAO_PROJECT_TOKEN };
  const request = async (operation, override, signal) => JSON.parse(await app.projectConversations({ ...identity, ...override, operation }, signal));
  return {
    env, request,
    read: (id, options) => request({ action: "read", id, ...options }),
    send: (id, text = "请推进到第三步") => request({ action: "send", id, text }),
  };
}

async function lead(app, pid, options = opts) {
  const m = await app.start("监督另外两个窗口的任务，并推进到第三步后汇总", project, pid, options);
  const child = calls.at(-1);
  return { ...caller(app, child), id: m.id, child };
}
const replay = (child, index) => child.line({ ...JSON.parse(child.input.trim().split("\n")[index]), isReplay: true });
const codexDone = (child, text = "已完成") => {
  child.line({ type: "item.completed", item: { type: "agent_message", text } });
  finish(child, { type: "turn.completed" });
};
const peerEvents = (app, id) => app.events(id).filter(e => e.k === "user" && e.projectFrom);

test("a live lead can only list/read/direct other unarchived conversations in its own project", async () => {
  const app = studio();
  const { id } = await app.start("检查第一步", project, "scope", opts);
  finish(calls[0]);
  const archived = await app.start("早期讨论", project, "scope", opts);
  finish(calls[1]);
  app.archive(archived.id, true);
  const outside = await app.start("同一个目录也不共享", project, "other", opts);
  const legacy = await app.start("迁移前属于另一个目录", project + "/legacy", "scope", opts);
  const supervisor = await lead(app, "scope");
  const list = { action: "list" };
  const { conversations } = await supervisor.request(list);
  assert.deepEqual(conversations.map(c => c.id), [id]);
  assert.equal(conversations[0].status, "done");
  for (const target of [supervisor.id, outside.id, archived.id, legacy.id, "../other", "missing"]) {
    await assert.rejects(supervisor.read(target), /未找到/);
    await assert.rejects(supervisor.send(target), /未找到/);
  }
  assert.ok(app.meta(archived.id).archivedAt);
  for (const patch of [{ agentId: "worker" }, { turnId: "old" }, { token: "0".repeat(48) }, { runId: outside.id }])
    await assert.rejects(supervisor.request(list, patch), /组长/);
  finish(supervisor.child);
  await app.send(supervisor.id, "继续监督");
  await assert.rejects(supervisor.request(list), /组长/);
  assert.equal((await caller(app, calls.at(-1)).read(id)).messages[0].text, "检查第一步");
});

test("bounded backwards pages preserve Unicode message order and exclude raw logs and attachments", async () => {
  const app = studio();
  const { id } = await app.start("开发目标", project, "pages", opts);
  const supervisor = await lead(app, "pages");
  app.pushExternal(id, { k: "user", text: "附件说明", attachments: [{ path: "/private/file", name: "secret" }] });
  app.pushExternal(id, { k: "tool", id: "sh", name: "Bash", summary: "private command" });
  app.pushExternal(id, { k: "tool_result", id: "sh", preview: "private output", isError: false });
  app.pushExternal(id, { k: "stderr", text: "private diagnostics" });
  const expected = Array.from({ length: 49 }, (_, i) => "阶段 " + i + " 星港\n" + "进度".repeat(150));
  for (const text of expected) app.pushExternal(id, { k: "text", text });
  for (let tokens = 1; tokens <= 250; tokens++) app.pushExternal(id, { k: "worker_tokens", id: "d", who: "codex", tokens });
  let page = await supervisor.read(id);
  assert.equal(page.messages.at(-1).text, expected.at(-1));
  assert.equal(page.lastSeq, app.events(id).at(-1).seq);
  assert.ok(page.olderCursor > 0);
  const all = [];
  for (;;) {
    assert.doesNotMatch(JSON.stringify(page), /secret|private|attachments|command|diagnostics/);
    all.unshift(...page.messages.map(m => m.text));
    if (!page.olderCursor) break;
    page = await supervisor.read(id, { before: page.olderCursor });
  }
  assert.deepEqual(all, ["开发目标", "附件说明", ...expected]);
  await assert.rejects(supervisor.read(id, { before: 2 }), /记录发生变化/);
});

test("a progress wait wakes on a reply, handles cancellation and rechecks the caller", async () => {
  const app = studio();
  const { id } = await app.start("执行中", project, "watch", opts);
  const supervisor = await lead(app, "watch");
  const afterSeq = (await supervisor.read(id)).lastSeq;
  const count = app.listenerCount("event");
  app.pushExternal(id, { k: "worker_tokens", id: "d", who: "codex", tokens: 55 });
  const next = supervisor.read(id, { afterSeq, waitSec: 2 });
  app.pushExternal(id, { k: "worker_tokens", id: "d", who: "codex", tokens: 100 });
  await setImmediate();
  assert.equal(app.listenerCount("event"), count + 1);
  app.pushExternal(id, { k: "text", text: "第三步完成" });
  const page = await next;
  assert.deepEqual(page.messages.map(m => m.text), ["第三步完成"]);
  assert.equal(app.listenerCount("event"), count);
  const wait = { action: "read", id, afterSeq: page.lastSeq, waitSec: 2 };
  const controller = new AbortController();
  const cancelled = supervisor.request(wait, {}, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, /组长/);
  assert.equal(app.listenerCount("event"), count);
  const closed = supervisor.request(wait);
  finish(supervisor.child);
  await assert.rejects(closed, /组长/);
  assert.equal(app.listenerCount("event"), count);
});

test("live instructions carry provenance, survive one lost echo and never bounce back", async () => {
  const app = studio();
  const { id } = await app.start("执行中", project, "live", opts);
  const child = calls[0];
  const worker = caller(app, child);
  replay(child, 0);
  const supervisor = await lead(app, "live");
  const [a, b] = await Promise.all([supervisor.send(id), supervisor.send(id)]);
  assert.deepEqual(a, b);
  assert.equal(a.delivery, "live");
  assert.ok(a.sid);
  await setImmediate();
  assert.match(child.input, /同项目指令/);
  assert.doesNotMatch(child.input, /用户在你工作时发来/);
  await assert.rejects(worker.send(supervisor.id), /不能发送/);
  finish(child);
  const fallback = calls[2];
  assert.equal(caller(app, fallback).env.MAO_PROJECT_READ_ONLY, "1");
  assert.match(fallback.input, /本轮协作请求/);
  assert.doesNotMatch(fallback.input, /当前用户请求/);
  finish(fallback);
  assert.equal(peerEvents(app, id).length, 1);
  const page = await supervisor.read(id);
  assert.equal(page.messages.find(m => m.seq === a.seq).from, supervisor.id);
  assert.equal(page.messages.filter(m => m.role === "delivery" && m.sid === a.sid).length, 1);
});

test("busy Codex queues a peer instruction alongside a real user message without redirecting", async () => {
  const app = studio();
  const { id } = await app.start("执行中", project, "queue", { ...opts, groupId: "second" });
  const supervisor = await lead(app, "queue");
  const receipt = await supervisor.send(id);
  assert.equal(receipt.delivery, "queued");
  await app.send(id, "用户补充目标", [], "queue");
  assert.equal(calls.length, 2);
  codexDone(calls[0]);
  const next = calls[2];
  assert.match(next.input, /同项目指令[\s\S]*请推进到第三步[\s\S]*任务中引导[\s\S]*用户补充目标/);
  assert.ok(next.args.some(a => a.includes('MAO_PROJECT_READ_ONLY="1"')));
  codexDone(next, "第三步完成");
  const update = await supervisor.read(id, { afterSeq: receipt.seq });
  assert.ok(update.messages.some(m => m.sid === receipt.sid && m.role === "delivery"));
  assert.ok(update.messages.some(m => m.text === "第三步完成"));
  assert.ok(!update.messages.some(m => m.role === "project"));
  assert.equal(update.status, "done");
});

test("no peer grants in plan mode, across a privilege change, during approval or after Stop", async () => {
  const app = studio();
  const { id } = await app.start("受保护的目标", project, "guards", opts);
  const supervisor = await lead(app, "guards", { ...opts, permission: "plan" });
  app.setOptions(supervisor.id, { ...opts, permission: "full" });
  assert.ok((await supervisor.read(id)).messages.length);
  await assert.rejects(supervisor.send(id), /不能发送/);
  const other = await lead(app, "guards");
  for (const patch of [{ permission: "full" }, { allowOnce: ["Bash(npm *)"] }, { paths: [{ path: project + "/extra", write: true }] }]) {
    app.setOptions(id, { ...opts, ...patch });
    await assert.rejects(other.send(id), /权限/);
  }
  app.setOptions(id, opts);
  app.pushExternal(id, { k: "attention", id: "native", open: true });
  await assert.rejects(other.send(id), /用户确认/);
  app.pushExternal(id, { k: "attention", id: "native", open: false });
  app.pushExternal(id, { k: "tool", name: "AskUserQuestion", summary: "是否允许", id: "ask" });
  await assert.rejects(other.send(id), /用户确认/);
  app.stop(id);
  await assert.rejects(other.send(id), /已停止/);
  calls[0].close(1);
  await assert.rejects(other.send(id), /已停止/);
  assert.equal(peerEvents(app, id).length, 0);
});

test("a privilege granted for the next user message cannot be consumed by a queued instruction", async () => {
  const app = studio();
  const { id } = await app.start("检查", project, "recheck", { ...opts, groupId: "second" });
  const supervisor = await lead(app, "recheck");
  await supervisor.send(id);
  app.setOptions(id, { ...opts, allowOnce: ["Bash(npm *)"] });
  codexDone(calls[0]);
  assert.equal(calls.length, 2);
  assert.deepEqual(app.meta(id).options.allowOnce, ["Bash(npm *)"]);
  assert.equal(app.events(id).some(e => e.k === "steer_ack"), false);
});

test("a handoff preserves the sender and does not give the recipient forwarding rights", async () => {
  const app = studio();
  const { id } = await app.start("待推进", project, "handoff", opts);
  finish(calls[0]);
  const supervisor = await lead(app, "handoff");
  const receipt = await supervisor.send(id);
  assert.equal(receipt.delivery, "started");
  finish(calls[2], { ...fail, result: "quota exceeded" });
  const next = calls[3];
  assert.equal(next.command, "fake-codex");
  assert.ok(next.input.includes("[同项目指令]") && next.input.includes(supervisor.id));
  assert.ok(next.args.some(a => a.includes('MAO_PROJECT_READ_ONLY="1"')));
  assert.equal(peerEvents(app, id).length, 1);
  codexDone(next);
});

test("a live process keeps its original privileges even if both conversations are downgraded", async () => {
  const app = studio();
  const full = { ...opts, permission: "full" };
  const { id } = await app.start("检查", project, "downgrade", full);
  const supervisor = await lead(app, "downgrade", full);
  app.setOptions(id, opts);
  app.setOptions(supervisor.id, opts);
  await assert.rejects(supervisor.send(id), /权限/);
  assert.equal(peerEvents(app, id).length, 0);
});

for (const quota of [true, false]) test("queued access is rechecked after " + (quota ? "a quota handoff" : "a late permission request"), async () => {
  const takeover = { id: "takeover", name: "接手组", lead: "claude", members: [] };
  const app = studio({ ...settings, groupPresets: [...settings.groupPresets, takeover] });
  const { id } = await app.start("检查", project, "handoff-" + quota, { ...opts, groupId: "second" });
  const supervisor = await lead(app, "handoff-" + quota, { ...opts, groupId: takeover.id });
  const receipt = await supervisor.send(id);
  if (quota) {
    app.setOptions(id, { ...opts, groupId: "second", permission: "full" });
    calls[0].stderr.write("quota exceeded");
    calls[0].close(1);
  } else {
    app.pushExternal(id, { k: "tool", name: "Bash", id: "sh", summary: "命令" });
    app.pushExternal(id, { k: "tool_result", id: "sh", preview: "requires approval", isError: true });
    codexDone(calls[0]);
  }
  assert.equal(calls.length, 2);
  assert.ok(app.events(id).some(e => e.k === "notice" && e.text.includes("同项目指令")));
  assert.equal(app.events(id).some(e => e.k === "steer_ack"), false);
  const report = await supervisor.read(id, { afterSeq: receipt.seq });
  assert.ok(report.messages.some(m => m.sid === receipt.sid && m.text.includes("未送达")));
});

test("the supervision request routes to internal tools with idle peers and without team members", async () => {
  const app = studio();
  const { id } = await app.start("已完成的目标", project, "guide", opts);
  finish(calls[0]);
  await app.start("请读取另一个对话的汇报", project, "guide", { ...opts, groupId: "second" });
  const codex = calls[1];
  codexDone(codex);
  const { child } = await lead(app, "guide");
  for (const prompt of [codex.input, child.args[child.args.indexOf("--append-system-prompt") + 1]]) {
    assert.match(prompt, /list_project_conversations.*read_project_conversation.*禁止用桌面.*send_project_instruction/);
    assert.match(prompt, /afterSeq.*waitSec/);
    assert.ok(!prompt.includes(id));
  }
});

test("only a pinned lead receives the management tool, revoking its epoch cancels a queued instruction", async () => {
  const app = studio();
  const target = await app.start("工作中", project, "pinned", {...opts,groupId:"second"});
  const worker = calls.at(-1);
  const regular = await lead(app,"pinned");
  await assert.rejects(regular.request({action:"coordinate",kind:"status"}),/统筹/);
  let epoch = 1;
  app.coordination = {
    access: (a,b) => a.coordinator ? epoch === 1 : undefined,
    epoch: m => m.coordinator ? epoch : undefined,
    brief: () => "测试统筹",
    tool: () => JSON.stringify({lead:"claude"}),
    assertRun() {},
  };
  const m = app.startManaged("核验模块",project,"pinned",opts,"claude",true,()=>{});
  const manager = caller(app,calls.at(-1));
  assert.equal(manager.env.MAO_COORDINATOR,"1");
  assert.ok(!manager.env.MAO_BOARD_PATH);
  assert.equal((await manager.request({action:"coordinate",kind:"status"})).lead,"claude");
  assert.equal((await manager.send(target.id)).delivery,"queued");
  epoch++;
  await assert.rejects(manager.read(target.id), /统筹|未找到/);
  codexDone(worker,"工作结束");
  assert.equal(app.isRunning(target.id),false);
  assert.equal(app.meta(m.id).coordinator,true);
});
test("editing next-turn permissions cannot elevate a running manager and its delegated child cannot forward", async () => {
  const app=studio();
  app.coordination={access:()=>undefined,epoch:m=>m.coordinator?1:undefined,assertRun(){},brief(){return "";},tool:(_,op,guard)=>{guard();return "{}";}};
  const boss=app.startManaged("统筹",project,"locked",opts,"claude",true,()=>{});
  const manager=caller(app,calls.at(-1));
  app.setOptions(boss.id,{...opts,permission:"full"});
  await assert.rejects(manager.request({action:"coordinate",kind:"create",task:"派工"}),/权限/);
  const worker=app.startManaged("工作",project,"locked",opts,"claude",false,()=>{},{id:boss.id,title:"统筹",epoch:1});
  const member=caller(app,calls.at(-1));
  assert.equal(member.env.MAO_PROJECT_READ_ONLY,"1");
  assert.equal(peerEvents(app,worker.id)[0].projectFrom.id,boss.id);
  await assert.rejects(member.send(boss.id),/转发|不能发送/);
});

for (const closed of [false, true]) test("stopping a manager cancels queued instructions " + (closed ? "after exit" : "during shutdown"), async () => {
  const app = studio();
  const target = await app.start("工作中", project, "stop-manager", { ...opts, groupId: "second" });
  const worker = calls.at(-1);
  app.coordination = {
    access: (a) => a.coordinator ? true : undefined,
    epoch: m => m.coordinator ? 1 : undefined,
    brief: () => "测试统筹",
    assertRun() {},
  };
  const m = app.startManaged("统筹", project, "stop-manager", opts, "claude", true, () => {});
  const child = calls.at(-1);
  const receipt = await caller(app, child).send(target.id);
  assert.equal(receipt.delivery, "queued");
  app.stop(m.id);
  if (closed) child.close(1);
  codexDone(worker);
  assert.equal(calls.length, 2);
  assert.equal(app.isRunning(target.id), false);
  assert.ok(app.events(target.id).some(e => e.k === "notice" && e.projectSid === receipt.sid && /未继续投递/.test(e.text)));
  if (!closed) child.close(1);
});
