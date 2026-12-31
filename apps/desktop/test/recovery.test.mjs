import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { DispatchStore } from "../../../packages/bridge/src/dispatchStore.ts";
import { calls, finish, opts, project, studio } from "./run-fixture.mjs";

const dispatch = join(dirname(project), "dispatch");
const sha = (text) => createHash("sha256").update(text).digest("hex");

async function fixture(state = "running", pid = 2147483647) {
  const owner = studio();
  const m = await owner.start("恢复测试", project, "p1", opts);
  finish(calls.at(-1));
  const id = "d" + randomBytes(8).toString("hex");
  const file = id + ".ts";
  writeFileSync(join(project, file), "original");
  const binding = { root: realpathSync(project), revision: 2, paths: [file], digests: [{ path: file, sha256: sha("original") }] };
  const job = {
    id, pid, runId: m.id, turn: "turn", leader: "claude", project, cwd: project, task: "修复列表滚动", who: "codex",
    mode: "workspace-write", dependsOn: [], requireVerified: false, writePaths: [file], revision: 2, queuedAt: Date.now(),
    state, binding, lease: { id, pid, who: "codex", writes: [join(project, file)], limit: 3, desktop: false },
    checking: state === "verifying" ? { ...binding, token: "must-never-be-reused" } : undefined,
  };
  const db = new DispatchStore(dispatch);
  db.save(job);
  const fn = join(owner.runDir(m.id), "meta.json");
  writeFileSync(fn, JSON.stringify({ ...owner.meta(m.id), status: "running" }));
  return { m, file, id, db, job };
}

test("Phase 2 restart reaps a dead verifier, records one interruption, and resumes with fresh verification", async () => {
  const { m, id, db, file } = await fixture("verifying");
  try {
    const first = studio();
    assert.equal(first.meta(m.id).status, "interrupted");
    const item = (await first.listActions()).find(a => a.runId === m.id);
    assert.equal(item.kind, "interrupted");
    assert.equal(item.taskId, id);
    assert.match(item.detail, /验证/);
    assert.equal(db.get(id).lease, undefined);
    const again = studio();
    assert.equal((await again.listActions()).filter(a => a.runId === m.id).length, 1);
    assert.equal(again.events(m.id).filter(e => e.k === "task_interrupted").length, 1);
    const n = calls.length;
    await again.handleAction(m.id, item.key, "resume");
    assert.equal(calls.length, n + 1);
    const prompt = again.events(m.id).filter(e => e.k === "user").at(-1).text;
    assert.ok(prompt.includes(file));
    assert.match(prompt, /修复列表滚动/);
    assert.match(prompt, /begin_verification/);
    assert.doesNotMatch(prompt, /must-never-be-reused/);
    assert.equal(db.get(id), undefined);
    assert.equal((await again.listActions()).some(a => a.taskId === id), false);
    await assert.rejects(again.handleAction(m.id, item.key, "resume"));
    finish(calls.at(-1));
  } finally { db.close(); }
});

test("Phase 2 resume detects same-size edits, validates confirmation against new bytes and allows safe abandon", async () => {
  const { m, id, db, file } = await fixture();
  try {
    const r = studio();
    const item = (await r.listActions()).find(a => a.taskId === id);
    const n = calls.length;
    writeFileSync(join(project, file), "modified");
    const warning = await r.handleAction(m.id, item.key, "resume");
    assert.deepEqual(warning.changed, [file]);
    assert.match(warning.warning, /1 个文件改动过/);
    assert.ok(warning.ticket);
    writeFileSync(join(project, file), "changed!");
    const next = await r.handleAction(m.id, item.key, "resume", warning.ticket);
    assert.notEqual(next.ticket, warning.ticket);
    assert.equal(calls.length, n);
    assert.equal(db.get(id).state, "interrupted");
    await r.handleAction(m.id, item.key, "abandon");
    assert.equal(calls.length, n);
    assert.equal(db.get(id), undefined);
    assert.equal(readFileSync(join(project, file), "utf8"), "changed!");
    assert.equal((await studio().listActions()).some(a => a.runId === m.id), false);
  } finally { db.close(); }
});

test("Phase 2 restart preserves live reservations and refuses unscoped continuation", async () => {
  const { m, id, db, job } = await fixture("running", process.pid);
  try {
    const r = studio();
    assert.equal(r.meta(m.id).status, "running");
    assert.equal((await r.listActions()).some(a => a.runId === m.id), false);
    assert.equal(db.get(id).lease.pid, process.pid);
    await assert.rejects(r.send(m.id, "抢占原任务"), /运行/);
    db.interrupt({ ...job, cwd: resolve(project, "..") }, "断开");
    const item = (await r.listActions()).find(a => a.taskId === id);
    await assert.rejects(r.handleAction(m.id, item.key, "resume"), /目录|项目/);
    assert.ok(db.get(id));
    await r.handleAction(m.id, item.key, "abandon");
  } finally { db.close(); }
});

test("Phase 2 an explicit stop survives a lost Bridge without a false recovery prompt", async () => {
  const r = studio();
  const m = await r.start("完成后主动停止", project, "p1", opts);
  const db = new DispatchStore(dispatch);
  const turn = r.active.get(m.id).computerTurn;
  try {
    const id = "d" + randomBytes(8).toString("hex");
    db.save({ id, runId: m.id, turn, state: "running", pid: 2147483647, task: "明确取消", who: "codex", project });
    r.stop(m.id);
    calls.at(-1).close(1);
    assert.equal((await r.listActions()).some(a => a.runId === m.id), false);
    assert.equal(db.get(id), undefined);
  } finally { db.close(); }
});

test("Phase 2 history and live events in two registered projects yield navigable and dismissible entries", async () => {
  const r = studio();
  const b = join(dirname(project), "another");
  mkdirSync(b, { recursive: true });
  const a = await r.start("项目一", project, "p1", opts);
  const c = await r.start("项目二", b, "p2", opts);
  r.pushExternal(a.id, { k: "delegate", id: "one", who: "codex", task: "整理图标" });
  r.pushExternal(a.id, { k: "delegate_result", id: "one", ok: true, reviewId: "review1" });
  const items = await r.listActions();
  const card = items.find(item => item.runId === a.id);
  assert.equal(card.projectId, "p1");
  assert.equal(card.taskId, "one");
  assert.equal(r.events(a.id).find(e => e.seq === card.seq).k, "delegate");
  r.pushExternal(c.id, { k: "attention", id: "confirm", open: true, title: "确认桌面操作" });
  assert.equal((await r.listActions()).filter(item => [a.id,c.id].includes(item.runId)).length, 2);
  r.pushExternal(c.id, { k: "attention", id: "confirm", open: false });
  r.pushExternal(a.id, { k: "task_review", id: "one", approved: true });
  assert.equal((await r.listActions()).filter(item => [a.id,c.id].includes(item.runId)).length, 0);
  finish(calls[0]);
  finish(calls[1]);
});

test("Phase 2 redispatch only arms the new turn and preserves recovery until the scheduler accepts it", async () => {
  const { m, id, db, job } = await fixture();
  try {
    db.save({ ...job, canRedispatch: true });
    const r = studio();
    const item = (await r.listActions()).find(a => a.taskId === id);
    assert.equal(item.canRedispatch, true);
    await r.handleAction(m.id, item.key, "redispatch");
    assert.ok(db.get(id).resumeTurn);
    assert.ok(r.events(m.id).at(-1).text.includes("list_tasks"));
    await assert.rejects(r.handleAction(m.id, item.key, "redispatch"));
    // Simulate a lead that exits before creating any MCP session.
    finish(calls.at(-1));
    assert.equal(db.get(id).resumeTurn, undefined);
    assert.equal((await r.listActions()).find(a => a.taskId === id).kind, "interrupted");
    await r.handleAction(m.id, item.key, "abandon");
  } finally { db.close(); }
});

test("Phase 2 older conversations without a scheduler snapshot require explicit review before continuation", async () => {
  const r = studio();
  const folder = join(project, "older-history");
  const m = await r.start("继续历史对话", folder, "p-old", opts);
  finish(calls.at(-1));
  writeFileSync(join(r.runDir(m.id), "meta.json"), JSON.stringify({ ...r.meta(m.id), status: "running" }));
  const recovered = studio();
  const card = (await recovered.listActions()).find(a => a.runId === m.id);
  const n = calls.length;
  const before = await recovered.handleAction(m.id, card.key, "resume");
  assert.match(before.warning, /没有.*文件记录/);
  writeFileSync(join(folder, "unseen.ts"), "updated");
  const after = await recovered.handleAction(m.id, card.key, "resume", before.ticket);
  assert.notEqual(before.ticket, after.ticket);
  assert.equal(calls.length, n);
  await recovered.handleAction(m.id, card.key, "resume", after.ticket);
  assert.equal(calls.length, n + 1);
  finish(calls.at(-1));
});

test("Phase 2 scanning indexed history doesn't duplicate concurrent events or return hidden projects", async () => {
  const r = studio();
  const current = await r.start("索引期间更新", project, "p-visible", opts);
  r.pushExternal(current.id, { k: "tool", id: "question", name: "AskUserQuestion", summary: "请选择范围" });
  const scan = r.listActions(new Set(["p-visible"]));
  r.pushExternal(current.id, { k: "user", text: "全部" });
  r.pushExternal(current.id, { k: "attention", id: "approval", title: "授权屏幕", open: true });
  const result = await scan;
  assert.equal(result.length, 1);
  assert.equal(result[0].title, "授权屏幕");
  assert.deepEqual(await r.listActions(new Set(["other"])), []);
  finish(calls.at(-1));
});
