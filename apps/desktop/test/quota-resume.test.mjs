import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import { writeFileSync, mkdirSync, symlinkSync, readFileSync } from "node:fs";
import path from "node:path";
import { studio, calls, opts, project, finish, fail, settings } from "./run-fixture.mjs";
import { DispatchStore } from "../../../packages/bridge/src/dispatchStore.ts";

const config = { ...settings, groupPresets: [{ id: "team", name: "工程组", lead: "claude", members: [] }, ...settings.groupPresets] };
const limit = { ...fail, result: "usage limit reached, retry after 60" };
const ok = { ok: true, note: "" };
let number = 0;
async function pause(t, init = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const dir = path.join(project, String(++number));
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "a.ts");
  writeFileSync(file, "base");
  const due = Date.now() + 60_000;
  let exhausted = false;
  const create = () => studio(config, undefined, (id) => {
    const until = id === "claude" ? due : due + 30_000;
    return !exhausted || Date.now() >= until ? ok :
      { ok: false, note: "额度用尽", quotaRetryAt: until };
  });
  const app = create();
  const { id } = await app.start("只修复工具栏", dir, "p" + number, { ...opts, groupId: "team", ...init });
  if (init.queued) await app.steer(id, "保留键盘操作", [], "queue");
  exhausted = true;
  finish(calls.at(-1), limit);
  assert.equal(app.busyForUpdate(), true);
  for (let i = 0; app.meta(id).quotaPause?.state === "saving" && i < 200_000; i++) await turn();
  const m = app.meta(id);
  assert.equal(m.status, "waiting");
  const plan = m.quotaPause;
  assert.equal(plan.state, "scheduled");
  assert.equal(plan.waitReason.kind, "quota_resume");
  assert.equal(plan.waitReason.retryAt, due);
  assert.equal(plan.waitReason.agentId, "claude");
  assert.equal(plan.files, 1);
  return { app, create, id, file, plan, due, dir, ready: () => { exhausted = false; } };
}

test("earliest quota window survives restart and concurrent polls launch exactly one turn with the missing instructions", async t => {
  const { app, create, id, plan } = await pause(t, { queued: true });
  const other = create();
  assert.equal(other.meta(id).quotaPause.id, plan.id);
  assert.equal((await other.listActions(undefined, id)).filter(a => a.kind === "quota").length, 1);
  t.mock.timers.tick(59_999);
  await other.checkQuotaResumes();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  await Promise.all([other.checkQuotaResumes(), other.checkQuotaResumes(), app.checkQuotaResumes()]);
  assert.equal(calls.length, 2);
  assert.match(calls[1].input, /只修复工具栏/);
  assert.match(calls[1].input, /保留键盘操作/);
  finish(calls[1], limit);
  t.mock.timers.tick(3600_000);
  await other.checkQuotaResumes();
  assert.equal(calls.length, 2);
  assert.notEqual(create().meta(id).quotaPause?.state, "scheduled");
});

test("manual resume consumes the same one-shot ticket, including during the automatic check", async t => {
  const { app, id, plan, ready } = await pause(t);
  ready();
  t.mock.timers.tick(60_000);
  await Promise.all([app.quotaAction(id, plan.id, "resume"), app.checkQuotaResumes()]);
  assert.equal(calls.length, 2);
  await assert.rejects(app.quotaAction(id, plan.id, "resume"));
  finish(calls[1]);
  await app.checkQuotaResumes();
  assert.equal(calls.length, 2);
  assert.equal((await app.listActions(undefined, id)).length, 0);
});

for (const command of ["cancel", "stop", "archive", "message"]) {
  test(command + " revokes a pending quota plan across restarts", async t => {
    const { app, id, plan, create, ready } = await pause(t);
    if (command === "cancel") await app.quotaAction(id, plan.id, "cancel");
    if (command === "stop") app.stop(id);
    if (command === "archive") app.archive(id, true);
    if (command === "message") { ready(); await app.send(id, "只回答问题"); finish(calls.at(-1)); }
    t.mock.timers.tick(65_000);
    const reboot = create();
    await reboot.checkQuotaResumes();
    assert.equal(reboot.meta(id).quotaPause, undefined);
    assert.equal(calls.length, command === "message" ? 2 : 1);
  });
}

test("external edit with identical size blocks the scheduled turn and raises one actionable issue", async t => {
  const { app, create, id, file } = await pause(t);
  writeFileSync(file, "edit");
  t.mock.timers.tick(60_000);
  await app.checkQuotaResumes();
  const other = create();
  writeFileSync(file, "base");
  await other.checkQuotaResumes();
  assert.equal(calls.length, 1);
  assert.equal(other.meta(id).quotaPause.state, "attention");
  const alerts = await other.listActions(undefined, id);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].detail, /SHA-256.*a\.ts/);
});

test("a living Phase 2 writer prevents quota resume and remains untouched", async t => {
  const { app, id, file, dir } = await pause(t);
  const db = new DispatchStore(app.dispatchDirectory);
  try {
    db.save({ id: "live", pid: process.pid, state: "running", runId: "other", cwd: dir,
      lease: { id: "live", runId: "other", pid: process.pid, writes: [file], who: "other", limit: 2, desktop: false } });
    t.mock.timers.tick(60_000);
    await app.checkQuotaResumes();
    assert.equal(calls.length, 1);
    assert.match(app.meta(id).quotaPause.detail, /占用|租约|文件锁/);
    assert.equal(db.get("live").pid, process.pid);
  } finally { db.settle("live", false); db.close(); }
});

test("project access loss cannot authorize automatic continuation", async t => {
  const { app, id } = await pause(t);
  app.ctx.canResume = () => false;
  t.mock.timers.tick(60_000);
  await app.checkQuotaResumes();
  assert.equal(calls.length, 1);
  assert.notEqual(app.meta(id).quotaPause.state, "scheduled");
});

test("a failed disk check burns the ticket even for a second process with a cached plan", async t => {
  const { app, create, id, file, plan } = await pause(t);
  const staleReader = create();
  writeFileSync(file, "external");
  t.mock.timers.tick(60_000);
  await app.checkQuotaResumes();
  writeFileSync(file, "base");
  await staleReader.checkQuotaResumes();
  assert.equal(calls.length, 1);
  const db = new DispatchStore(app.dispatchDirectory);
  try {
    assert.equal(db.pendingResume(id, plan.id), undefined);
    assert.deepEqual(db.resumeLeases(), []);
  } finally { db.close(); }
});

test("a different account cannot fire or consume this account's ticket", async t => {
  const { app, create, id, dir } = await pause(t);
  const other = create();
  other.ctx.dispatchDirectory = path.join(project, "different");
  t.mock.timers.tick(60_000);
  await other.checkQuotaResumes();
  assert.equal(calls.length, 1);
  assert.equal(create().meta(id).quotaPause.state, "scheduled");
  await app.checkQuotaResumes();
  assert.equal(calls.length, 2);
  finish(calls.at(-1));
});

test("early manual click gives feedback when no group is ready, preserving automatic recovery", async t => {
  const { app, id, plan } = await pause(t);
  await assert.rejects(app.quotaAction(id, plan.id, "resume"), /仍不可用|尚未恢复/);
  assert.equal(app.meta(id).quotaPause.state, "scheduled");
  t.mock.timers.tick(60_000);
  await app.checkQuotaResumes();
  assert.equal(calls.length, 2);
  finish(calls.at(-1));
});

test("the quota lease stays visible until the lead exits; it does not conflict with its own workers", async t => {
  const { app, id, file } = await pause(t);
  t.mock.timers.tick(60_000);
  await app.checkQuotaResumes();
  const db = new DispatchStore(app.dispatchDirectory);
  try {
    assert.equal(db.resumeLeases("peer").length, 1);
    assert.equal(db.resumeLeases(id).length, 0);
    assert.equal(db.resumeLeases()[0].runId, id);
    finish(calls[1]);
    assert.equal(db.resumeLeases().length, 0);
  } finally { db.close(); }
});

test("a newly introduced symlink or missing ticket never launches a model", async t => {
  const { app, create, id, dir, file, plan } = await pause(t);
  if (process.platform !== "win32") symlinkSync(file, path.join(dir, "link.ts"));
  else {
    const db = new DispatchStore(app.dispatchDirectory);
    try { db.cancelResume(id, plan.id); } finally { db.close(); }
  }
  t.mock.timers.tick(90_000);
  const other = create();
  await other.checkQuotaResumes();
  assert.equal(calls.length, 1);
  assert.equal(other.meta(id).quotaPause.state, "attention");
});

test("normal message and archive beat a pending poll even with a stale view in memory", async t => {
  const { app, id, create } = await pause(t);
  const old = create();
  app.archive(id, true);
  t.mock.timers.tick(60_000);
  await old.checkQuotaResumes();
  assert.equal(calls.length, 1);
  assert.ok(create().meta(id).archivedAt);
});

test("a crash after claiming but before launch is at-most-once and asks for manual review", async t => {
  const { app, create, id, plan } = await pause(t);
  const db = new DispatchStore(app.dispatchDirectory);
  try { db.cancelResume(id, plan.id); } finally { db.close(); }
  const restarted = create();
  t.mock.timers.tick(60_000);
  await restarted.checkQuotaResumes();
  assert.equal(calls.length, 1);
  assert.equal(restarted.meta(id).quotaPause.state, "attention");
});

test("quota after a real two-lead handoff retains original and later queued instructions, excluding completed turns", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const dir = path.join(project, String(++number));
  mkdirSync(dir, { recursive: true });
  const until = Date.now() + 50_000;
  const exhausted = new Set();
  const create = () => studio(config, undefined, id => {
    const due = until + (id === "claude" ? 0 : 20_000);
    return !exhausted.has(id) || Date.now() >= due ? ok : { ok: false, note: "额度用尽", quotaRetryAt: due };
  });
  const app = create();
  const { id } = await app.start("之前已完成的无关需求", dir, "p" + number, { ...opts, groupId: "team" });
  finish(calls[0]);
  await app.send(id, "本轮只修改统计逻辑");
  await app.steer(id, "保留分页", [], "queue");
  exhausted.add("claude");
  finish(calls[1], limit);
  assert.equal(calls[2].command, "fake-codex");
  await app.steer(id, "沿用原始排序", [], "queue");
  exhausted.add("codex");
  calls[2].stderr.write("usage limit reached, retry after 70");
  calls[2].close(1);
  for (let i = 0; app.meta(id).quotaPause?.state === "saving" && i < 200_000; i++) await turn();
  assert.equal(app.meta(id).quotaPause?.waitReason?.retryAt, until);
  t.mock.timers.tick(50_000);
  const other = create();
  await other.checkQuotaResumes();
  assert.equal(calls.length, 4);
  const prompt = calls[3].input.split("用户本轮要求（含排队补充）").at(-1);
  assert.match(prompt, /本轮只修改统计逻辑.*保留分页.*沿用原始排序/s);
  assert.doesNotMatch(prompt, /之前已完成的无关需求/);
  finish(calls[3]);
  await other.checkQuotaResumes();
  assert.equal(calls.length, 4);
});

test("changing the selected team's membership with the same id and lead requires a person, not a silent reroute", async t => {
  const { app, id } = await pause(t);
  const original = app.ctx.groups;
  app.ctx.groups = () => original().map(g => g.id === "team" ? { ...g, members: [{ id: "codex", role: "组员" }] } : g);
  t.mock.timers.tick(60_000);
  await app.checkQuotaResumes();
  assert.equal(calls.length, 1);
  assert.equal(app.meta(id).quotaPause?.state, "attention");
  assert.match(app.meta(id).quotaPause.detail, /工作组/);
});

test("a guessed reset or missing balance never arms a one-hour model request", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const dir = path.join(project, String(++number));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "test.ts"), "let unchanged = true");
  const state = who => who === "claude"
    ? { ok: false, note: "额度用尽", estimatedReset: true, quotaRetryAt: Date.now() + 3600000 }
    : { ok: false, note: "余额不足" };
  const app = studio(config, undefined, state);
  const { id } = await app.start("保留现场", dir, "p" + number, { ...opts, groupId: "team" });
  for (let i = 0; app.meta(id).quotaPause?.state === "saving" && i < 200_000; i++) await turn();
  const pause = app.meta(id).quotaPause;
  assert.equal(pause?.state, "attention");
  assert.match(pause.detail, /恢复时间/);
  assert.equal(pause.files, 1);
  assert.equal((await app.listActions(undefined, id)).filter(a => a.kind === "quota").length, 1);
  t.mock.timers.tick(7_200_000);
  const reboot = studio(config);
  await reboot.checkQuotaResumes();
  assert.equal(calls.length, 0);
  await reboot.quotaAction(id, pause.id, "cancel");
  assert.equal(reboot.meta(id).quotaPause, undefined);
});

test("a fresh provider subscription window replaces an inferred retry time", async t => {
  const member = await import("../src/main/memberstatus.ts");
  const agent = "claude";
  const now = Date.now();
  t.after(() => member.clearLimit(agent, true));
  member.noteDelegationError(agent, "usage limit reached");
  const current = member.memberState(agent, { installed: () => true, auth: () => ({}), isAgy: () => false,
    quota: () => ({ claude: { at: now, short: { resetsAt: now + 45_000, usedPercent: 100 } } }) });
  assert.equal(current.quotaRetryAt, now + 45_000);
  assert.notEqual(current.estimatedReset, true);
  assert.equal(member.earliestBack([agent]), now + 45_000);
});

test("renaming a thread while its file check is underway retains the claimed lease until lead exit", async t => {
  const { app, id } = await pause(t);
  t.mock.timers.tick(60_000);
  const pending = app.checkQuotaResumes();
  for (let i = 0; !app.quotaOwners.has(id) && i < 200_000; i++) await turn();
  assert.ok(app.quotaOwners.has(id));
  app.rename(id, "修改后标题");
  await pending;
  const db = new DispatchStore(app.dispatchDirectory);
  try {
    assert.equal(calls.length, 2);
    assert.equal(db.resumeLeases().find(l => l.runId === id)?.runId, id);
    finish(calls[1]);
    assert.equal(db.resumeLeases().length, 0);
  } finally { db.close(); }
});

test("cancelling while hashing wins without launching a worker or leaking the claim", async t => {
  const { app, id, plan } = await pause(t);
  t.mock.timers.tick(60_000);
  const pending = app.checkQuotaResumes();
  for (let i = 0; !app.quotaOwners.has(id) && i < 200_000; i++) await turn();
  assert.ok(app.quotaOwners.has(id));
  await app.quotaAction(id, plan.id, "cancel");
  await pending;
  assert.equal(calls.length, 1);
  const db = new DispatchStore(app.dispatchDirectory);
  try {
    assert.equal(db.resumeLeases().length, 0);
    assert.equal(db.pendingResume(id, plan.id), undefined);
  } finally { db.close(); }
  assert.equal(app.meta(id).status, "stopped");
});

test("editing an earlier file while a later file is being hashed invalidates the entire resume snapshot", async t => {
  const promises = (await import("node:fs")).promises;
  const { syncBuiltinESMExports } = await import("node:module");
  const { snapshot } = await import("../src/main/quotaResume.ts");
  const dir = path.join(project, String(++number));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "a.ts"), "aaa");
  writeFileSync(path.join(dir, "b.ts"), "bbb");
  let first;
  const read = promises.readFile;
  const mock = t.mock.method(promises, "readFile", async function(file, ...rest) {
    const result = await read.call(this, file, ...rest);
    if (first) writeFileSync(first, "ccc");
    first = file;
    return result;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(snapshot(dir, "test"), /修改|变化/);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("idle updates wait for checkpoint writes, due tickets, file checks and the resumed lead", async t => {
  const { app, id, create } = await pause(t);
  assert.equal(app.busyForUpdate(), true);
  t.mock.timers.tick(60_000);
  assert.equal(app.busyForUpdate(), true);
  const checking = app.checkQuotaResumes();
  assert.equal(app.busyForUpdate(), true);
  await checking;
  assert.equal(calls.length, 2);
  assert.equal(app.busyForUpdate(), true);
  finish(calls.at(-1));
  assert.equal(app.busyForUpdate(), false);
  assert.equal(create().meta(id).status, "done");
});

test("installer blocking a due resume cannot consume its one-shot ticket", async t => {
  const { app, id, plan, create } = await pause(t);
  app.ctx.beforeTurn = () => { throw new Error("正在安装"); };
  t.mock.timers.tick(60_000);
  await app.checkQuotaResumes();
  assert.equal(calls.length, 1);
  assert.equal(app.meta(id).quotaPause?.id, plan.id);
  const restart = create();
  await restart.checkQuotaResumes();
  assert.equal(calls.length, 2);
  finish(calls.at(-1));
  assert.equal(restart.meta(id).status, "done");
});

test("availability is rechecked after hashing, before consuming the ticket", async t => {
  const { app, id } = await pause(t);
  t.mock.timers.tick(60_000);
  const checking = app.checkQuotaResumes();
  for (let i = 0; !app.quotaOwners.has(id) && i < 200_000; i++) await turn();
  assert.ok(app.quotaOwners.has(id));
  app.ctx.memberState = () => ({ ok: false, note: "登录账号已失效" });
  await checking;
  assert.equal(calls.length, 1);
  assert.equal(app.meta(id).quotaPause?.state, "attention");
  assert.equal(app.busyForUpdate(), false);
});

for (const coordinator of [true, false]) {
  test((coordinator ? "coordinator" : "managed module") + " never switches to an ordinary team on exhaustion", async () => {
    const app = studio(config);
    const meta = app.startManaged("继续推进模块", project, "assigned", { ...opts, groupId: "team" }, "claude", coordinator, () => {});
    finish(calls[0], limit);
    assert.equal(calls.length, 1);
    assert.equal(app.meta(meta.id).quotaPause, undefined);
    assert.equal(app.meta(meta.id).managedLead, "claude");
    assert.equal(app.meta(meta.id).status, "failed");
    assert.ok(app.events(meta.id).some(e => e.k === "notice" && e.text.includes("负责人") && e.text.includes("手动")));
  });
}

test("a delayed handoff keeps only the unfinished Claude request and does not duplicate live receipts", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const due = Date.now() + 60_000;
  const dir = path.join(project, String(++number));
  const app = studio(config);
  const { id } = await app.start("已结束的旧任务", dir, "p" + number, { ...opts, groupId: "team" });
  const child = calls[0];
  const replay = i => child.line({ ...JSON.parse(child.input.trim().split("\n")[i]), isReplay: true });
  replay(0);
  await app.steer(id, "引导新的任务", [], "steer");
  await app.steer(id, "保留队列顺序", [], "queue");
  await turn();
  child.line({ type: "result", subtype: "success", is_error: false, result: "完成" });
  replay(1);
  app.ctx.memberState = () => Date.now() >= due ? ok : { ok: false, note: "额度用尽", quotaRetryAt: due };
  finish(child, limit);
  for (let i = 0; app.meta(id).quotaPause?.state === "saving" && i < 200_000; i++) await turn();
  t.mock.timers.tick(60_000);
  await app.checkQuotaResumes();
  assert.equal(calls.length, 2);
  const prompt = calls[1].input.split("用户本轮要求（含排队补充）").at(-1);
  assert.match(prompt, /引导新的任务.*保留队列顺序/s);
  assert.doesNotMatch(prompt, /已结束的旧任务/);
  assert.equal(app.events(id).filter(e => e.k === "steer_ack").length, 2);
  finish(calls[1]);
});

test("switching the group's login profile invalidates a future unattended request", async t => {
  const { app, id } = await pause(t);
  app.ctx.settings = () => ({ ...config, ownLogins: { claude: true } });
  t.mock.timers.tick(60_000);
  await app.checkQuotaResumes();
  assert.equal(calls.length, 1);
  assert.equal(app.meta(id).quotaPause?.state, "attention");
});

function sender(app, child) {
  const file = child.args[child.args.indexOf("--mcp-config") + 1];
  const { env } = JSON.parse(readFileSync(file, "utf8")).mcpServers["mao-bridge"];
  const { MAO_CONVERSATION_ID: runId, MAO_TURN_ID: turnId, MAO_LEAD: agentId, MAO_PROJECT_TOKEN: token } = env;
  return (id, text) => app.projectConversations({ runId, turnId, agentId, token, operation: { action: "send", id, text } });
}

test("a project instruction cannot cancel another conversation's scheduled ticket", async t => {
  const { app, id, dir, plan, ready } = await pause(t);
  ready();
  await app.start("监督同项目", dir, app.meta(id).projectId, { ...opts, groupId: "team" });
  await assert.rejects(sender(app, calls[1])(id, "请继续推进"), /等待额度/);
  assert.equal(app.meta(id).quotaPause?.id, plan.id);
  assert.equal(calls.length, 2);
  finish(calls[1]);
  await app.quotaAction(id, plan.id, "cancel");
});

for (const withdrawn of [true, false]) test("delayed project instruction " + (withdrawn ? "rechecks project membership" : "keeps attribution and cannot relay"), async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const due = Date.now() + 60_000, dir = path.join(project, String(++number)), pid = "p" + number;
  let limited = false;
  const create = () => studio(config, undefined, () => !limited || Date.now() >= due ? ok :
    { ok: false, note: "额度用尽", quotaRetryAt: due });
  const app = create();
  const target = await app.start("开发任务", dir, pid, { ...opts, groupId: "team" });
  finish(calls[0]);
  const source = await app.start("监督同项目", dir, pid, { ...opts, groupId: "team" });
  await sender(app, calls[1])(target.id, "请推进到第三步");
  finish(calls[1]);
  limited = true;
  finish(calls[2], limit);
  for (let i = 0; app.meta(target.id).quotaPause?.state === "saving" && i < 200_000; i++) await turn();
  assert.equal(app.meta(target.id).quotaPause?.state, "scheduled");
  if (withdrawn) app.archive(source.id, true);
  t.mock.timers.tick(60_000);
  const restart = create();
  await restart.checkQuotaResumes();
  if (withdrawn) {
    assert.equal(calls.length, 3);
    assert.equal(restart.meta(target.id).quotaPause?.state, "attention");
  } else {
    assert.equal(calls.length, 4);
    assert.match(calls[3].input, /同项目指令.*不能授权.*请推进到第三步/s);
    await assert.rejects(sender(restart, calls[3])(source.id, "转发"), /不能发送|不能转发/);
    finish(calls[3]);
  }
});

for (const coordinator of [true, false]) for (const revoked of [false, true]) {
  test((coordinator ? "manager" : "isolated module") + " one-shot resume " + (revoked ? "checks the project's epoch" : "keeps its assigned lead on restart"), async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const due = Date.now() + 60_000, dir = path.join(project, String(++number)), pid = "p" + number;
    mkdirSync(dir, { recursive: true });
    let epoch = 7, exhausted = false;
    const create = () => {
      const app = studio(config, undefined, who => who !== "claude" || !exhausted || Date.now() >= due ? ok :
        { ok: false, note: "额度用尽", quotaRetryAt: due });
      const ordinary = app.ctx.group;
      app.ctx.group = m => m.managedLead ? { id: "default", lead: m.managedLead, members: [], name: "指定负责人" } : ordinary(m);
      app.coordination = {
        epoch: m => m.coordinator ? epoch : undefined,
        resumeEpoch: () => epoch, assertRun() {}, brief: () => "项目当前状态",
        access: () => true, receipt: () => undefined,
        resumeManager() { throw new Error("automatic continuation must not reset manager receipts"); },
      };
      return app;
    };
    const app = create();
    const from = coordinator ? undefined : app.startManaged("项目统筹", project, pid, opts, "claude", true, () => {});
    if (from) finish(calls.at(-1));
    const { id } = app.startManaged("只修改指定任务", dir, pid, opts, "claude", coordinator, () => {},
      from && { id: from.id, title: from.title, epoch });
    const original = calls.length;
    exhausted = true;
    finish(calls.at(-1), limit);
    for (let i = 0; app.meta(id).quotaPause?.state === "saving" && i < 200_000; i++) await turn();
    assert.equal(calls.length, original);
    assert.equal(app.meta(id).quotaPause?.state, "scheduled", app.meta(id).quotaPause?.detail);
    assert.equal(app.meta(id).quotaPause.waitReason.agentId, "claude");
    if (revoked) epoch++;
    t.mock.timers.tick(60_000);
    const restart = create();
    await restart.checkQuotaResumes();
    if (revoked) {
      assert.equal(calls.length, original);
      assert.equal(restart.meta(id).quotaPause?.state, "attention");
    } else {
      assert.equal(calls.length, original + 1);
      const active = restart.meta(id);
      assert.equal(active.managedLead, "claude");
      assert.equal(active.turnLead, "claude");
      assert.equal(active.coordinator, coordinator);
      assert.equal(active.isolatedModule, !coordinator);
      assert.equal(active.options.groupId, undefined);
      assert.match(calls.at(-1).input, /只修改指定任务/);
      exhausted = true;
      restart.ctx.memberState = () => ({ ok: false, note: "额度用尽", quotaRetryAt: Date.now() + 120_000 });
      finish(calls.at(-1), limit);
      assert.equal(restart.meta(id).quotaPause, undefined);
      assert.equal(calls.length, original + 1);
    }
  });
}

for (const unavailable of [false, true]) test("deleting the explicit team prevents " + (unavailable ? "deferred" : "immediate") + " handoff", async () => {
  const current = { ...config };
  const app = studio(current);
  const { id } = await app.start("不要改派", project, "removed-team", { ...opts, groupId: "team" });
  current.groupPresets = current.groupPresets.filter(g => g.id !== "team");
  if (unavailable) app.ctx.memberState = () => ({ ok: false, note: "额度用尽", quotaRetryAt: Date.now() + 60_000 });
  finish(calls[0], limit);
  assert.equal(calls.length, 1);
  assert.equal(app.meta(id).status, "failed");
  assert.equal(app.meta(id).quotaPause, undefined);
  assert.ok(app.events(id).some(e => e.k === "notice" && /重新选择工作组/.test(e.text)));
});

test("a pending human approval blocks an automatic resumption", async t => {
  const { app, id } = await pause(t);
  app.pushExternal(id, { k: "tool", id: "cmd", name: "Bash", summary: "审批" });
  app.pushExternal(id, { k: "tool_result", id: "cmd", isError: true, preview: "requires approval" });
  t.mock.timers.tick(60_000);
  await app.checkQuotaResumes();
  assert.equal(calls.length, 1);
  assert.equal(app.meta(id).quotaPause?.state, "attention");
  assert.ok((await app.listActions(undefined, id)).some(a => a.kind === "approval"));
});

test("an exception after claiming a ticket cannot leak an update lock or leave a running ghost", async t => {
  const { app, id } = await pause(t);
  app.turn = () => { throw new Error("无法启动组长"); };
  t.mock.timers.tick(60_000);
  await app.checkQuotaResumes();
  assert.equal(calls.length, 1);
  assert.equal(app.meta(id).status, "failed");
  assert.equal(app.busyForUpdate(), false);
  const db = new DispatchStore(app.dispatchDirectory);
  try { assert.equal(db.resumeLeases().length, 0); } finally { db.close(); }
});

test("links, big files and huge projects are watched instead of refusing the automatic continuation", async () => {
  const { snapshot, checkSnapshot } = await import("../src/main/quotaResume.ts");
  const { utimesSync, truncateSync, rmSync } = await import("node:fs");
  const dir = path.join(project, String(++number));
  mkdirSync(path.join(dir, "media"), { recursive: true });
  mkdirSync(path.join(dir, "src"));
  for (const name of ["a.ts", "b.ts"]) writeFileSync(path.join(dir, "src", name), name);
  const video = path.join(dir, "media", "clip.mp4");
  writeFileSync(video, "");
  truncateSync(video, 40 * 1024 ** 2);
  if (process.platform !== "win32") symlinkSync("a.ts", path.join(dir, "src", "link.ts"));
  const before = await snapshot(dir, "task");
  checkSnapshot(before, await snapshot(dir, "task"));
  const changed = async (limit) => {
    const now = await snapshot(dir, "task", limit);
    try { checkSnapshot(limit ? changed.before : before, now); } catch (e) { return e.message; }
  };
  if (process.platform !== "win32") {
    rmSync(path.join(dir, "src", "link.ts"));
    symlinkSync("b.ts", path.join(dir, "src", "link.ts"));
    assert.match(await changed(), /src\/link\.ts/);
    rmSync(path.join(dir, "src", "link.ts"));
    symlinkSync("a.ts", path.join(dir, "src", "link.ts"));
    assert.equal(await changed(), undefined);
  }
  // Only the size and time tell that a big file changed.
  utimesSync(video, new Date(), new Date(Date.now() + 5000));
  assert.match(await changed(), /media\/clip\.mp4/);

  const small = { file: 1024, bytes: 1024 ** 2, files: 2 };
  changed.before = await snapshot(dir, "task", small);
  assert.ok(changed.before.digests.length <= 3, "one entry for the rest of a folder");
  assert.equal(await changed(small), undefined);
  writeFileSync(path.join(dir, "src", "z.ts"), "new");
  assert.match(await changed(small), /src\/（其余文件）/);
  rmSync(path.join(dir, "src", "z.ts"));
  assert.equal(await changed(small), undefined);

  const budget = { file: 1024, bytes: 6, files: 100 };
  changed.before = await snapshot(dir, "task", budget);
  assert.equal(await changed(budget), undefined);
  writeFileSync(path.join(dir, "src", "b.ts"), "bb.ts");
  assert.match(await changed(budget), /src\/b\.ts/);
});
