import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CoordinationRuntime } from "../src/main/coordinationRuntime.ts";

function example(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "studio-plan-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const project = { id: "p", folder: root, name: "One" };
  const modules = [{ id: "worker", projectId: "p", workdir: root, status: "done", startedAt: 1, endedAt: 2 }];
  const runs = Object.assign(new EventEmitter(), {
    list: () => modules,
    meta: (id) => modules.find((m) => m.id === id),
    startManaged(task, workdir, projectId, options, lead, coordinator, register) {
      const next = {
        id: "r" + modules.length,
        workdir,
        projectId,
        options,
        turnLead: lead,
        coordinator,
        startedAt: 3,
        status: "done",
      };
      register(next.id);
      modules.push(next);
      return next;
    },
    isRunning: () => false,
    wakeManager: () => true,
    pushExternal: () => {},
  });
  const data = { owner: "alice", published: [], installs: [] };
  const env = {
    owner: () => data.owner,
    folder: root,
    runs,
    projects: () => [project],
    leads: () => ["claude", "codex"],
    changed() {},
    git: {
      registeredTree: () => false,
      runRelease: async (batch, guard) => {
        guard();
        data.published.push(batch.publish);
        return { stage: batch.publish ? "published" : "ready", detail: "done", candidate: "e".repeat(40), digest: "digest" };
      },
    },
    update: { authorize: (g) => data.installs.push(g), cancel() {}, status() {} },
  };
  const control = new CoordinationRuntime(env);
  t.after(() => control.close());
  const command = (a) => control.command("p", a);
  const tool = (op) => control.tool(modules[1], { action: "coordinate", ...op }, () => {});
  const setup = (mode) => command({ action: "setup", mode, goal: "验收", lead: "claude" });
  return { data, control, env, setup, command, tool, modules };
}
test("project setup, scope and manual choices survive a new owner session without transferring authority", async (t) => {
  const { setup, command, tool, control, modules, data } = example(t);
  await command({ action: "scope", id: "worker", scope: "excluded" });
  await setup("managed");
  assert.equal(control.access(modules[1], modules[0], false), false);
  assert.doesNotMatch(await tool({ kind: "status" }), /worker/);
  await command({ action: "scope", id: "worker", scope: "managed" });
  await command({ action: "lock", id: "worker", lock: "defer" });
  await assert.rejects(tool({ kind: "decide", id: "worker", choice: "include", reason: "now" }), /锁定/);
  assert.equal(control.access(modules[1], modules[0], true), true);
  data.owner = "bob";
  assert.equal(control.list().p.runId, undefined);
  assert.equal(control.access(modules[1], modules[0], false), false);
  await assert.rejects(tool({ kind: "status" }), /统筹/);
});
test("a changed plan prevents an outstanding approval from authorizing a new candidate", async (t) => {
  const { setup, command } = example(t);
  await setup("managed");
  await assert.rejects(command({ action: "publish", revision: 0, candidate: "e".repeat(40) }), /候选|变化|失效/);
});

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { setImmediate as tick } from "node:timers/promises";

async function reviewed(t, mode) {
  const v = example(t);
  const { setup, command, tool, env } = v;
  const root = env.folder;
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.org");
  git("commit", "--allow-empty", "-q", "-m", "baseline");
  git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
  writeFileSync(path.join(root, "feature.txt"), "scope\n");
  git("add", "feature.txt");
  git("commit", "-q", "-m", "feature");
  const commit = git("rev-parse", "HEAD");
  await command({
    action: "plan",
    version: "2.6.0",
    target: "main",
    remote: "https://github.com/WenzhuoFAN/claude-studio.git",
    notes: "test",
  });
  await setup(mode);
  await tool({ kind: "decide", id: "worker", choice: "include", reason: "needed" });
  const review = { kind: "assess", id: "worker", commit, verdict: "passed", evidence: "independently checked feature" };
  await assert.rejects(tool(review), /inspect/);
  assert.match(await tool({ kind: "inspect", id: "worker", commit }), /feature.txt/);
  await tool(review);
  return v;
}
test("managed mode stops twice, first before publishing and then before installation", async (t) => {
  const { tool, command, control, data } = await reviewed(t, "managed");
  await tool({ kind: "submit" });
  await tick();
  const v = control.list().p;
  assert.equal(v.release.stage, "ready");
  assert.deepEqual(data.published, [false]);
  const approval = { revision: v.revision, candidate: v.release.candidate };
  await command({ action: "publish", ...approval });
  await tick();
  assert.deepEqual(data.published, [false, true]);
  assert.equal(data.installs.length, 0);
  await command({ action: "install", ...approval });
  assert.equal(data.installs.length, 1);
  assert.ok(control.valid(data.installs[0]));
  await command({ action: "cancelInstall" });
  assert.equal(control.valid(data.installs[0]), false);
});
test("an approved automatic project can complete the same flow with no manual confirmation", async (t) => {
  const { control, tool, data } = await reviewed(t, "auto");
  await tool({ kind: "submit" });
  await tick();
  assert.deepEqual(data.published, [true]);
  assert.ok(control.valid(data.installs[0]));
  assert.equal(data.installs[0].projectId, "p");
  assert.equal(data.installs[0].commit, "e".repeat(40));
});
test("a last minute defer invalidates the running build and installation before external effects", async (t) => {
  const { env, command, tool, data, control } = await reviewed(t, "auto");
  let resume;
  env.git.runRelease = async (_, guard) => {
    await new Promise((r) => {
      resume = r;
    });
    guard();
    data.published.push(true);
  };
  await tool({ kind: "submit" });
  await command({ action: "lock", id: "worker", lock: "defer" });
  resume();
  await tick();
  assert.equal(control.list().p.release, undefined);
  assert.deepEqual(data.published, []);
  assert.deepEqual(data.installs, []);
});
test("a newly added module wakes an idle manager once, without a second token-triggered wake", async (t) => {
  const { env, setup, control, modules } = example(t);
  let calls = 0;
  env.runs.listActions = async () => [];
  env.runs.wakeManager = () => {
    calls++;
    return true;
  };
  await setup("managed");
  modules.push({ ...modules[0], id: "new", status: "running", endedAt: undefined });
  control.observe();
  assert.equal(control.busy(), true);
  for (let i = 0; i < 5; i++) control.observe();
  await new Promise((r) => setTimeout(r, 1700));
  assert.equal(calls, 1);
  control.observe();
  assert.equal(control.busy(), false);
});
test("a manager never receives a second tool grant through an excluded or retired conversation", async (t) => {
  const { setup, command, modules, control, tool } = example(t);
  await setup("managed");
  const first = modules[1];
  await command({ action: "setup", lead: "codex", goal: "接班", mode: "managed" });
  await assert.rejects(tool({ kind: "status" }), /统筹/);
  assert.equal(control.access(modules[2], first, true), false);
  assert.equal(control.access(first, modules[0], false), false);
});
test("a routed instruction does not authorize the newly created module to resend", async (t) => {
  const { setup, tool, modules, control } = example(t);
  await setup("managed");
  const assignment = { kind: "create", lead: "codex", task: "Build new module" };
  const result = await tool(assignment);
  assert.equal(await tool(assignment), result);
  assert.equal(modules.length, 3);
  assert.equal(control.access(modules[2], modules[1], true), false);
});
test("an archived module does not permanently block the next release", async (t) => {
  const { control, tool, modules, command } = await reviewed(t, "auto");
  await tool({ kind: "submit" });
  await tick();
  modules[0].archivedAt = 3;
  control.observe();
  await command({ action: "next" });
  assert.equal(control.list().p.modules.worker.choice, "defer");
});
test("a waiting file claim and a stalled module are coalesced into a single follow-up", async (t) => {
  const { control, env, setup, modules } = example(t);
  modules[0].status = "running";
  modules[0].lastAt = 1;
  let calls = 0;
  env.runs.listActions = async () => [];
  env.runs.wakeManager = () => {
    calls++;
    return true;
  };
  await setup("managed");
  control.signal("worker", "conflict");
  control.stalls();
  control.stalls();
  await new Promise((r) => setTimeout(r, 1700));
  assert.equal(calls, 1);
});
test("removing the project or disabling a pinned lead immediately invalidates its turn", async (t) => {
  const { setup, env, control, modules } = example(t);
  await setup("managed");
  env.leads = () => ["codex"];
  assert.equal(control.epoch(modules[1]), undefined);
  env.leads = () => ["claude", "codex"];
  env.projects = () => [];
  assert.equal(control.epoch(modules[1]), undefined);
});
test("a late public receipt is logged but never schedules installation for a cancelled plan", async (t) => {
  const { env, control, command, tool, data } = await reviewed(t, "auto");
  let finish;
  env.git.runRelease = async (_, guard, progress) => {
    guard();
    progress({ stage: "publishing", detail: "上传中", candidate: "f".repeat(40) });
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  await tool({ kind: "submit" });
  await command({ action: "pauseRelease", on: true });
  finish({ stage: "published", detail: "已核实", candidate: "f".repeat(40) });
  await tick();
  assert.match(JSON.stringify(control.list().p.history), /已公开/);
  assert.equal(data.installs.length, 0);
});
test("disabling the lead after publication preserves the verified receipt without authorizing installation", async (t) => {
  const { env, control, tool, data } = await reviewed(t, "auto");
  const publish = env.git.runRelease;
  env.git.runRelease = async (batch, guard, progress) => {
    const receipt = await publish(batch, guard);
    progress({ stage: "publishing", detail: "正在公开", candidate: receipt.candidate });
    env.leads = () => ["codex"];
    control.observe();
    return receipt;
  };
  await tool({ kind: "submit" });
  await tick();
  const saved = new CoordinationRuntime(env).list().p;
  assert.equal(saved.release.stage, "published");
  assert.equal(saved.release.candidate, "e".repeat(40));
  assert.ok(saved.history.some((h) => h.text === saved.release.detail));
  assert.equal(data.installs.length, 0);
});
test("a fresh manager turn after Stop cannot revive previously queued instructions", async (t) => {
  const { control, modules, setup } = example(t);
  await setup("auto");
  const lead = modules[1];
  const original = control.epoch(lead);
  control.resumeManager(lead);
  assert.equal(control.epoch(lead), original);
  lead.status = "stopped";
  control.resumeManager(lead);
  lead.status = "running";
  assert.notEqual(control.epoch(lead), original);
});

test("a manager can see a quota wait without the resume capability and cannot pass the paused module", async t => {
  const { setup, modules, tool } = example(t);
  await setup("auto");
  Object.assign(modules[0], { status: "waiting", quotaPause: {
    id: "secret-ticket", owner: "private-owner", state: "scheduled", since: 1, pending: 1,
    waitReason: { kind: "quota_resume", until: 123456789 },
  } });
  const snapshot = await tool({ kind: "status" });
  assert.equal(JSON.parse(snapshot).modules[0].quotaResume, "scheduled");
  assert.doesNotMatch(snapshot, /secret-ticket|private-owner/);
  await assert.rejects(tool({ kind: "assess", id: "worker", verdict: "passed", evidence: "done" }), /完成/);
});

test("quota resumption respects the current supervisor, manual takeover, deferrals and account", async (t) => {
  const { setup, modules, command, control, data } = example(t);
  await setup("auto");
  const [worker, manager] = modules;
  worker.managedLead = "codex";
  manager.managedLead = "claude";
  const epoch = control.resumeEpoch(manager);
  assert.equal(typeof epoch, "number");
  assert.equal(control.resumeEpoch(worker), epoch);
  await command({ action: "scope", id: "worker", scope: "manual" });
  assert.equal(control.resumeEpoch(worker), undefined);
  assert.notEqual(control.resumeEpoch(manager), epoch);
  await command({ action: "scope", id: "worker", scope: "managed" });
  await command({ action: "lock", id: "worker", lock: "defer" });
  assert.equal(control.resumeEpoch(worker), undefined);
  await command({ action: "lock", id: "worker", lock: "include" });
  assert.equal(typeof control.resumeEpoch(worker), "number");
  worker.workdir += "-moved";
  assert.equal(control.resumeEpoch(worker), undefined);
  data.owner = "guest";
  assert.equal(control.resumeEpoch(manager), undefined);
});
