// Real proposal isolation, file writes, task stream and desktop replay. Only the model is stubbed.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as drain } from "node:timers/promises";
import { WorkerTail } from "../../../apps/desktop/src/main/workers.ts";
import { deriveCards, deriveTasks, blockedBy, taskState } from "../../../apps/desktop/src/renderer/src/derive.ts";

const root = mkdtempSync(join(tmpdir(), "studio-delivery-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
for (const key of Object.keys(process.env)) if (key.startsWith("MAO_")) delete process.env[key];
process.env.MAO_LOG_DIR = join(root, "logs");
process.env.MAO_TURN_ID = "delivery";
const { Scheduler } = await import("../dist/tasks.js");
const { stats } = await import("../dist/coordination.js");
const { observations } = await import("../dist/outcomes.js");
const { stageBefore, stageAfter, review } = await import("../dist/review.js");
const read = (file) => readFileSync(file, "utf8");
const sha = (text) => createHash("sha256").update(text).digest("hex");
const result = (agent, changes = {}) => ({
  agent, status: "completed", ok: true, durationSec: 0, finalAnswer: "done", exitCode: 0,
  filesChanged: { added: [], modified: [], deleted: [], ...changes }, errors: [], stderrTail: "", logFile: "",
});

function replay() {
  const events = [];
  new WorkerTail(process.env.MAO_LOG_DIR, (ev) => events.push({ ...ev, seq: events.length, t: ev.at }), "delivery").stop();
  const { byId } = deriveTasks(deriveCards(events));
  return { events, byId, card: (id) => byId.get(id).card };
}

async function fixture(t, edits = { "A.ts": "new" }, prepare) {
  const cwd = mkdtempSync(join(root, "fixture-"));
  const file = (p = "A.ts") => join(cwd, p);
  for (const name of Object.keys(edits)) writeFileSync(file(name), "old");
  const stage = await stageBefore(cwd);
  for (const [name, text] of Object.entries(edits)) {
    if (text === null) unlinkSync(join(stage.cwd, name));
    else writeFileSync(join(stage.cwd, name), text);
  }
  const proposal = await stageAfter(stage);
  const seen = [];
  const s = new Scheduler(async (who) => {
    if (who === "editor") return { result: result(who, proposal.files), reviewId: proposal.id, checks: proposal.checks };
    seen.push(read(file()));
    return { result: result(who) };
  }, prepare);
  t.after(() => s.close());
  const parent = s.submit("editor", { cwd, task: "edit", mode: "workspace-write" });
  await s.wait([parent]);
  const decide = async (decision = "approve", files) => {
    const r = await review(proposal.id, decision, files);
    if (r.complete) s.reviewed(proposal.id, r.approved);
    return r;
  };
  const child = () => s.submit("reader", { cwd, task: "read", mode: "read-only", dependsOn: [parent], requireVerified: true });
  const pass = () => s.verify([parent], "integration", true, "checked " + read(file()));
  return { s, parent, decide, child, pass, file, seen, cwd };
}

for (const scenario of ["before-approval", "after-edit"]) {
  test("P0-1 " + scenario + " keeps the same dependent queued until the new contents are verified", async (t) => {
    const { s, parent, file, pass, decide, child, seen } = await fixture(t);
    if (scenario === "before-approval") pass();
    await decide();
    if (scenario === "after-edit") {
      pass();
      writeFileSync(file(), "bad"); // same length
    }
    const id = child();
    const pending = await s.wait([id]);
    assert.deepEqual(seen, [], "an unverified revision reached the worker");
    assert.equal(s.list()[1].state, "queued");
    assert.deepEqual(s.list()[1].waitingVerification, [parent]);
    assert.match(pending.text, /重新验证/);
    const stale = replay().card(parent);
    assert.equal(stale.verification.status, "stale");
    assert.equal(stale.fileReviews[0].status, "needs_reverify");
    writeFileSync(file(), "fixed");
    pass();
    assert.equal((await s.wait([id])).isError, false);
    assert.deepEqual(seen, ["fixed"]);
    const ok = replay().card(parent);
    assert.equal(ok.verification.status, "passed");
    assert.ok(ok.verification.revision > stale.verification.revision);
    assert.deepEqual(ok.verification.digests, [{ path: "A.ts", sha256: sha("fixed") }]);
    assert.equal(ok.fileReviews[0].status, "approved_written");
  });
}

test("P0-1 checks disk again after async member preparation and before the worker sees files", async (t) => {
  const gate = Promise.withResolvers();
  const { s, child, decide, pass, seen, file } = await fixture(t, undefined, async (who) => {
    if (who === "reader") await gate.promise;
    return who;
  });
  await decide();
  pass();
  const id = child();
  writeFileSync(file(), "bad");
  gate.resolve();
  await drain();
  assert.deepEqual(seen, []);
  assert.equal(s.list()[1].waitReason.kind, "verification");
  writeFileSync(file(), "fixed");
  pass();
  await s.wait([id]);
  assert.deepEqual(seen, ["fixed"]);
});

test("P0-1 a changed input during a test cannot be stamped with the newer contents at report time", async (t) => {
  const { s, parent, child, decide, seen, file } = await fixture(t);
  await decide();
  const token = s.beginVerification([parent]);
  writeFileSync(file(), "bad");
  assert.match(s.verify([parent], "integration", true, "ok", token), /重新验证/);
  await s.wait([child()]);
  assert.deepEqual(seen, []);
  assert.equal(replay().card(parent).verification.status, "stale");
  assert.throws(() => s.verify([parent], "integration", true, "ok", token));
  writeFileSync(file(), "fixed");
  s.verify([parent], "integration", true, "ok", s.beginVerification([parent]));
  await drain();
  assert.deepEqual(seen, ["fixed"]);
});

test("P0-1 replacing a tracked file with a symlink fails closed even for a second report", async (t) => {
  const { s, parent, child, decide, pass, seen, file } = await fixture(t);
  await decide();
  pass();
  writeFileSync(file("other"), "new");
  unlinkSync(file());
  symlinkSync(file("other"), file());
  await s.wait([child()]);
  assert.equal(replay().card(parent).verification.status, "stale");
  assert.match(pass(), /重新验证/);
  assert.deepEqual(seen, []);
});

test("P0-1 scopes the snapshot to delivered paths, including deleted files", async (t) => {
  const { s, parent, child, decide, pass, seen, file } = await fixture(t, { "A.ts": "new", "B.ts": null });
  await decide();
  pass();
  writeFileSync(file("unrelated"), "changed");
  await s.wait([child()]);
  assert.deepEqual(seen, ["new"]);
  assert.deepEqual(replay().card(parent).verification.digests, [{ path: "A.ts", sha256: sha("new") }, { path: "B.ts", sha256: null }]);
  writeFileSync(file("B.ts"), "");
  const id = child();
  await s.wait([id]);
  assert.deepEqual(seen, ["new"]);
  assert.equal(s.list().at(-1).state, "queued");
});

test("P0-1 an expired pass is removed from ranking and only changed files require reverification", async (t) => {
  const { s, parent, pass, decide, file } = await fixture(t, { "A.ts": "new", "B.ts": "new" });
  await decide();
  const before = stats().get("editor")?.verified ?? 0;
  pass();
  const row = () => observations(process.env.MAO_LOG_DIR).find((r) => r.id === parent);
  assert.equal(row().verified, true);
  writeFileSync(file("B.ts"), "bad");
  assert.equal(s.list()[0].verification.status, "stale");
  assert.equal(row().verified, undefined);
  assert.equal(row().firstFailed, undefined);
  assert.equal(stats().get("editor").verified, before);
  assert.deepEqual(replay().card(parent).fileReviews, [
    { path: "A.ts", status: "approved_written" }, { path: "B.ts", status: "needs_reverify" },
  ]);
  assert.doesNotMatch(JSON.stringify(row()), /A\.ts|B\.ts|sha256/);
});

test("P0-1 a stale pass is found before unavailable member preparation can fail the job", async (t) => {
  const prepared = [];
  const { s, child, file, pass, decide } = await fixture(t, undefined, async (who) => {
    prepared.push(who);
    if (who === "reader") throw new Error("unavailable");
    return who;
  });
  await decide();
  pass();
  writeFileSync(file(), "bad");
  await s.wait([child()]);
  assert.deepEqual(prepared, ["editor"]);
  assert.equal(s.list()[1].waitReason.kind, "verification");
});

test("P0-1 a new verification after a same-length edit binds to a newer revision even between refreshes", async (t) => {
  const { parent, file, decide, pass } = await fixture(t);
  await decide();
  pass();
  const revision = replay().card(parent).verification.revision;
  writeFileSync(file(), "two");
  pass();
  const current = replay().card(parent).verification;
  assert.ok(current.revision > revision);
  assert.deepEqual(current.digests, [{ path: "A.ts", sha256: sha("two") }]);
});

test("P0-1 another approval on the same path invalidates the previous task even if the bytes already match", async (t) => {
  const cwd = mkdtempSync(join(root, "same-write-"));
  const stage = await stageBefore(cwd);
  writeFileSync(join(stage.cwd, "same.ts"), "new");
  const proposal = await stageAfter(stage);
  const s = new Scheduler(async (who) => {
    if (who === "direct") writeFileSync(join(cwd, "same.ts"), "new");
    return { result: result(who, proposal.files), reviewId: who === "staged" ? proposal.id : undefined };
  });
  t.after(() => s.close());
  const job = { task: "write", mode: "workspace-write", cwd };
  const a = s.submit("direct", job);
  await s.wait([a]);
  s.verify([a], "check", true, "ok");
  await s.wait([s.submit("staged", job)]);
  const r = await review(proposal.id, "approve");
  s.reviewed(proposal.id, r.approved);
  assert.equal(replay().card(a).verification.status, "stale");
});

test("P0-1 idle tasks notify the panel about external changes without a list or launch", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { parent, file, pass, decide } = await fixture(t);
  await decide();
  pass();
  writeFileSync(file(), "bad");
  t.mock.timers.tick(3000);
  const stale = replay().events.filter((ev) => ev.id === parent && ev.k === "verification" && ev.status === "stale");
  assert.equal(stale.length, 1, "exactly one invalidation should be published");
});

test("P0-2 partial review replays written, pending and rejected files without releasing dependents", async (t) => {
  const { s, parent, decide, child, seen, file } = await fixture(t, { "A.ts": "new", "B.ts": "new" });
  const before = replay().card(parent);
  assert.equal(taskState(before).label, "待审查");
  assert.equal(s.list()[0].review.status, "pending");
  assert.equal((await decide("approve", ["A.ts"])).complete, false);
  const progress = replay().card(parent);
  assert.deepEqual(s.list()[0].review, { status: "partial", total: 2, written: 1, pending: 1, rejected: 0 });
  assert.ok(progress.reviewId);
  assert.deepEqual(progress.fileReviews, [{ path: "A.ts", status: "approved_written" }, { path: "B.ts", status: "pending" }]);
  await decide("reject", ["B.ts"]);
  const end = replay().card(parent);
  assert.deepEqual(s.list()[0].review, { status: "partial", total: 2, written: 1, pending: 0, rejected: 1 });
  assert.equal(read(file()), "new");
  assert.equal(read(file("B.ts")), "old");
  assert.equal(taskState(end).label, "部分合并");
  assert.deepEqual(end.fileReviews, [{ path: "A.ts", status: "approved_written" }, { path: "B.ts", status: "rejected" }]);
  assert.equal((await s.wait([child()])).isError, true);
  assert.deepEqual(seen, []);
});

test("P0-2 conflicted files stay pending until individually resolved", async (t) => {
  const { parent, decide, file } = await fixture(t, { "A.ts": "new", "B.ts": "new" });
  writeFileSync(file("B.ts"), "external");
  assert.deepEqual((await decide()).conflicts, ["B.ts"]);
  assert.equal(replay().card(parent).fileReviews[1].status, "pending");
  assert.equal(read(file("B.ts")), "external");
  writeFileSync(file("B.ts"), "old");
  await decide();
  assert.equal(taskState(replay().card(parent)).label, "全部合并");
});

test("P0-2 only a fully approved proposal can unblock an edit dependency", async (t) => {
  const { s, decide, parent, file, pass, child, seen } = await fixture(t);
  const reviewId = s.list()[0].reviewId;
  await decide("reject");
  assert.equal(s.list()[0].review.status, "rejected");
  assert.equal(taskState(replay().card(parent)).label, "已拒绝");
  await assert.rejects(review(reviewId, "approve"));
  s.reviewed(reviewId, true);
  pass();
  assert.equal((await s.wait([child()])).isError, true);
  assert.deepEqual(seen, []);
  assert.equal(read(file()), "old");
});

test("P0-1 overlapping verification sessions cannot receive a late result from an older test", async (t) => {
  const { s, parent, decide, pass, file, child } = await fixture(t);
  await decide();
  const old = s.beginVerification([parent]);
  writeFileSync(file(), "newer");
  const current = s.beginVerification([parent]);
  assert.throws(() => s.verify([parent], "test", true, "late", old), /验证编号/);
  assert.throws(pass, /验证编号/);
  s.verify([parent], "test", true, "current", current);
  assert.equal((await s.wait([child()])).isError, false);
});

test("P0-3 scheduler sends approval then verification waits through the real desktop stream", async (t) => {
  const { s, parent, child, decide, pass } = await fixture(t);
  const id = child();
  const expectWait = (kind) => {
    const ui = replay();
    const reason = { kind, taskId: parent };
    assert.deepEqual(s.list()[1].waitReason, reason);
    assert.deepEqual(ui.card(id).waitReason, reason);
    assert.deepEqual(blockedBy(ui.card(id), ui.byId), [parent]);
  };
  expectWait("approval");
  await decide();
  await s.wait([id]);
  expectWait("verification");
  assert.equal(replay().card(parent).verification, undefined, "copy preflight is not an integration check");
  pass();
  await s.wait([id]);
  assert.equal(replay().card(id).waitReason, undefined);
  assert.equal(s.list()[1].waitReason, undefined);
});

test("P0-3 local contention identifies member, files, dependency and capacity, then clears on cancel", async (t) => {
  const gate = Promise.withResolvers();
  const s = new Scheduler(async (who) => {
    await gate.promise;
    return { result: result(who) };
  });
  t.after(() => { gate.resolve(); s.close(); });
  const edit = (who, file) => s.submit(who, { cwd: root, task: "edit", mode: "workspace-write", writePaths: [file] });
  const owner = edit("busy", "src/**");
  const member = edit("busy", "other");
  const files = edit("other", "src/A.ts");
  const dep = s.submit("dep", { cwd: root, task: "read", mode: "read-only", dependsOn: [owner] });
  edit("two", "a");
  edit("three", "b");
  const limit = edit("four", "c");
  const { card } = replay();
  assert.deepEqual(card(member).waitReason, { kind: "member", agentId: "busy" });
  assert.deepEqual(card(files).waitReason, { kind: "files", taskId: owner });
  assert.deepEqual(card(dep).waitReason, { kind: "dependency", taskId: owner });
  assert.deepEqual(card(limit).waitReason, { kind: "capacity" });
  s.cancel(member, "cancel");
  assert.equal(replay().card(member).waitReason, undefined);
  gate.resolve();
  await s.wait([owner, files, dep, limit]);
  assert.equal(replay().card(files).waitReason, undefined);
});

test("P0-3 a file lease held by another scheduler has its own wait reason", async (t) => {
  process.env.MAO_CAPACITY_DIR = mkdtempSync(join(root, "capacity-"));
  const a = new Scheduler(async (who) => ({ result: result(who), reviewId: "lease" }));
  const b = new Scheduler(async (who) => ({ result: result(who) }));
  delete process.env.MAO_CAPACITY_DIR;
  t.after(() => { a.close(); b.close(); });
  const edit = { cwd: root, task: "edit", mode: "workspace-write", writePaths: ["src/A.ts"] };
  a.submit("one", edit);
  await drain();
  assert.equal(a.list()[0].state, "review");
  const id = b.submit("two", edit);
  await drain();
  assert.deepEqual(replay().card(id).waitReason, { kind: "external_files" });
  a.reviewed("lease", false);
  await b.wait([id]);
  assert.equal(b.list()[0].state, "done");
});
