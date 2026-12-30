import test from "node:test";
import assert from "node:assert/strict";
import { initialCoordination, eligible } from "../src/main/coordination.ts";
test("a project defaults to management with no lead and no automatic release", () => {
  const c = initialCoordination("p1");
  assert.equal(c.mode, "managed");
  assert.equal(c.runId, undefined);
  assert.equal(eligible(c), false);
});
import { Plans, abandonedCandidates, editPlan, decideModule, recordReview, hasAccess, unassignedCommits, updateModules } from "../src/main/coordination.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const configured = () => ({
  ...initialCoordination("p"),
  runId: "boss",
  lead: "codex",
  version: "2.6.0",
  remote: "https://github.com/team/project.git",
  target: "main",
  modules: { a: { scope: "managed" }, b: { scope: "managed" } },
});
test("manual choices survive replanning and invalidate a candidate built before the change", () => {
  const c = configured();
  editPlan(c, { action: "lock", id: "a", lock: "include" });
  assert.throws(() => decideModule(c, "a", "defer", "unfinished"), /锁定/);
  decideModule(c, "b", "defer", "waiting on tests");
  assert.equal(eligible(c), false);
  recordReview(c, "a", "passed", "verified target on clean checkout", "a".repeat(40), "b".repeat(40));
  assert.equal(eligible(c), true);
  c.release = { stage: "ready", detail: "", candidate: "a".repeat(40) };
  const revision = c.revision;
  editPlan(c, { action: "lock", id: "b", lock: "include" });
  assert.ok(c.revision > revision);
  assert.equal(c.release, undefined);
  assert.equal(eligible(c), false);
  updateModules(c, [
    { id: "a", status: "running" },
    { id: "b", status: "done" },
  ]);
  assert.equal(c.modules.a.lock, "include");
  assert.equal(c.modules.a.verdict, undefined);
});
test("manual takeover preserves reading but exclusion prevents it and cannot be undone by a model", () => {
  const c = configured();
  editPlan(c, { action: "scope", id: "a", scope: "manual" });
  assert.ok(hasAccess(c, "a", false));
  assert.ok(!hasAccess(c, "a", true));
  editPlan(c, { action: "scope", id: "a", scope: "excluded" });
  assert.ok(!hasAccess(c, "a", false));
  assert.throws(() => recordReview(c, "a", "passed", "test"), /排除|接管/);
  assert.throws(() => editPlan(c, { action: "scope", id: "__proto__", scope: "managed" }));
  editPlan(c, { action: "pause", on: true });
  assert.ok(!hasAccess(c, "b", true));
});
test("plans survive restart, isolate owners, and reject credentials in repository settings", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "coord-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = new Plans(dir, "alice");
  const c = configured();
  a.save(c);
  assert.equal(new Plans(dir, "alice").get("p").lead, "codex");
  assert.equal(new Plans(dir, "bob").get("p").lead, undefined);
  assert.throws(() =>
    editPlan(c, {
      action: "plan",
      version: "1.2.3",
      target: "main",
      notes: "",
      remote: "https://token@example.com/project",
    }),
  );
  assert.throws(() => editPlan(c, { action: "plan", version: "1.2.3", target: "--force", notes: "", remote: "" }));
});

test("later activity cannot revoke an already authorized installation", () => {
  const c = configured();
  c.revision = 12;
  c.release = { stage: "published", candidate: "a".repeat(40), detail: "verified" };
  updateModules(c, [{ id: "another", status: "running", startedAt: 90 }]);
  assert.equal(c.revision, 12);
});
test("a shared branch cannot smuggle an undecided ancestor into an accepted module", () => {
  const c = configured();
  const earlier = "f".repeat(40);
  const included = "e".repeat(40);
  const base = "a".repeat(40);
  Object.assign(c.modules.a, {
    choice: "include",
    verdict: "passed",
    base,
    commit: included,
    ancestry: [earlier, included],
  });
  c.modules.b.choice = "defer";
  assert.equal(eligible(c), false);
  Object.assign(c.modules.b, { choice: "include", verdict: "passed", base, commit: earlier, ancestry: [earlier] });
  assert.equal(eligible(c), true);
  recordReview(c, "b", "rework", "retest needed");
  assert.equal(c.modules.b.commit, earlier);
  assert.equal(eligible(c), false);
});

test("waiting modules invalidate stale acceptance even on first observation and cannot release until rechecked", () => {
  const c = configured();
  decideModule(c, "a", "include", "deliver");
  decideModule(c, "b", "defer", "later");
  recordReview(c, "a", "passed", "previous tests", "a".repeat(40), "b".repeat(40));
  assert.equal(eligible(c), true);
  updateModules(c, [{ id: "a", status: "waiting", startedAt: 1, endedAt: 2 }]);
  assert.equal(c.modules.a.verdict, undefined);
  assert.equal(eligible(c), false);
  updateModules(c, [{ id: "a", status: "done", startedAt: 3, endedAt: 4 }]);
  assert.equal(eligible(c), false);
  recordReview(c, "a", "passed", "resumed and reverified", "a".repeat(40), "b".repeat(40));
  assert.equal(eligible(c), true);
});

test("a shared-folder module with several commits is released once each of them is named", () => {
  const c = configured();
  const [base, first, second, third] = ["a", "1", "2", "3"].map((x) => x.repeat(40));
  c.modules.a.choice = "include";
  c.modules.b.choice = "defer";
  recordReview(c, "a", "passed", "all tests ran", third, base, [first, second, third]);
  assert.deepEqual(unassignedCommits(c), [first, second]);
  assert.equal(eligible(c), false);
  recordReview(c, "a", "passed", "all tests ran", third, base, [first, second, third], [first]);
  assert.deepEqual(unassignedCommits(c), [second]);
  recordReview(c, "a", "passed", "all tests ran", third, base, [first, second, third], [first, second]);
  assert.equal(eligible(c), true);
  // The other conversation turns out to own one of them and is not part of this batch.
  recordReview(c, "b", "rework", "unfinished", second);
  assert.equal(eligible(c), false);
  assert.deepEqual(unassignedCommits(c), [second]);
});

test("a plan remembers the candidates it gave up, never the current one", () => {
  const c = configured();
  const old = "c".repeat(40), current = "d".repeat(40);
  c.release = { stage: "failed", detail: "failed", candidate: old };
  editPlan(c, { action: "pauseRelease", on: true });
  c.release = { stage: "ready", detail: "", candidate: current };
  assert.deepEqual(abandonedCandidates(c), [old]);
});
