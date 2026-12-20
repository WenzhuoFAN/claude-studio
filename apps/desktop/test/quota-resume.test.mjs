import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import { writeFileSync, mkdirSync, symlinkSync } from "node:fs";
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
  for (let i = 0; app.meta(id).quotaPause?.state === "saving" && i < 5000; i++) await turn();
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
  for (let i = 0; app.meta(id).quotaPause?.state === "saving" && i < 5000; i++) await turn();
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
  for (let i = 0; app.meta(id).quotaPause?.state === "saving" && i < 5000; i++) await turn();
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
  for (let i = 0; !app.quotaOwners.has(id) && i < 5000; i++) await turn();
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
  for (let i = 0; !app.quotaOwners.has(id) && i < 5000; i++) await turn();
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
