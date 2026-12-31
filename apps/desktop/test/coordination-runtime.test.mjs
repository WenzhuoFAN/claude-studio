import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
    lastOutput: (id) => runs.meta(id).lastAt ?? 0,
    wakeManager: () => true,
    pushExternal: () => {},
  });
  const data = { owner: "alice", published: [], installs: [], dropped: [] };
  const env = {
    owner: () => data.owner,
    folder: root,
    runs,
    projects: () => [project],
    leads: () => ["claude", "codex"],
    changed() {},
    git: {
      registeredTree: () => false,
      refreshTarget: async () => true,
      dropCandidates: async (...args) => { data.dropped.push(args); return 0; },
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
test("a coordinating conversation starts with the chosen permission and models", async (t) => {
  const { setup, command, modules } = example(t);
  const base = { action: "setup", mode: "managed", goal: "验收" };
  await assert.rejects(command({ ...base, lead: "claude", options: { permission: "plan" } }), /计划权限/);
  assert.equal(modules.length, 1);
  await command({ ...base, lead: "claude", options: { permission: "auto", claudeModel: "opus", claudeEffort: "high" } });
  assert.deepEqual(modules[1].options, { codexModel: "", codexEffort: "", permission: "auto", claudeModel: "opus", claudeEffort: "high" });
  await setup("auto");
  assert.equal(modules.length, 2);
  await command({ ...base, lead: "codex" });
  assert.equal(modules[2].options.permission, "whitelist");
});
test("new modules stay within the manager's work group", async (t) => {
  const { setup, tool, modules, env } = example(t);
  env.group = () => ({ id: "team", name: "Team", lead: "claude", members: [] });
  await setup("managed");
  assert.deepEqual(JSON.parse(await tool({ kind: "status" })).leads, ["claude"]);
  await assert.rejects(tool({ kind: "create", task: "Build", lead: "codex" }), /指定智能体/);
  await tool({ kind: "create", task: "Build" });
  assert.equal(modules[2].options.groupId, "team");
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
test("only silence counts as a stall, neither a long turn nor a sleeping computer", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1e12 });
  const minute = 60_000;
  const { control, env, setup, modules } = example(t);
  await setup("managed");
  const [worker, lead] = modules;
  Object.assign(worker, { status: "running", lastAt: Date.now() });
  lead.status = "running";
  control.observe();
  const output = { worker: Date.now(), [lead.id]: 0 };
  env.runs.lastOutput = (id) => output[id];
  const signals = [];
  control.signal = (...args) => signals.push(args);
  for (let i = 0; i < 40; i++) {
    t.mock.timers.tick(minute);
    output.worker = Date.now();
    control.stalls();
  }
  assert.deepEqual(signals, []);
  t.mock.timers.tick(8 * 60 * minute);
  for (let i = 0; i < 15; i++) {
    control.stalls();
    t.mock.timers.tick(minute);
  }
  assert.deepEqual(signals, [], "the lid was closed, the module had no chance to work");
  t.mock.timers.tick(minute);
  control.stalls();
  assert.deepEqual(signals, [["worker", "stall"]]);
});
test("a plan holds back only the version it publishes itself", async (t) => {
  const { control, command, tool, env } = await reviewed(t, "managed");
  const holds = (version, click = false) => control.managesUpdate("2.5.9", version, click);
  assert.equal(holds("2.6.0"), false, "2.6.0 came out another way, the plan only names it");
  let finish;
  env.git.runRelease = () => new Promise((resolve) => (finish = resolve));
  await tool({ kind: "submit" });
  assert.equal(holds("2.6.0"), true);
  finish({ stage: "published", detail: "done", candidate: "e".repeat(40), digest: "digest" });
  await tick();
  assert.equal(holds("2.6.0"), true);
  assert.equal(holds("2.6.0", true), true);
  assert.equal(holds("2.6.1"), false, "a later release does not wait for an older approval");
  assert.equal(control.managesUpdate("2.6.0", "2.6.0"), false);
  await command({ action: "pause", on: true });
  assert.equal(holds("2.6.0"), true, "never silently");
  assert.equal(holds("2.6.0", true), false, "a paused plan has no approval to offer");
});
test("the manager names the commits of a shared branch that belong to the module", async (t) => {
  const { env, tool, modules } = await reviewed(t, "managed");
  const git = (...args) => execFileSync("git", args, { cwd: env.folder, encoding: "utf8" }).trim();
  const first = git("rev-parse", "HEAD");
  writeFileSync(path.join(env.folder, "second.txt"), "more\n");
  git("add", "second.txt");
  git("commit", "-q", "-m", "second step");
  const commit = git("rev-parse", "HEAD");
  modules.push({ ...modules[0], id: "other" });
  await tool({ kind: "decide", id: "other", choice: "defer", reason: "later" });
  const inspect = async () => JSON.parse(await tool({ kind: "inspect", id: "worker", commit }));
  assert.deepEqual((await inspect()).unassigned, [first + " feature"]);
  const review = { kind: "assess", id: "worker", commit, verdict: "passed", evidence: "checked both steps" };
  assert.equal(JSON.parse(await tool(review)).eligible, false);
  await assert.rejects(tool({ kind: "submit" }), new RegExp(first.slice(0, 10) + ".*commits"));
  await assert.rejects(tool({ ...review, commits: ["9".repeat(40)] }), /inspect/);
  assert.equal(JSON.parse(await tool({ ...review, commits: [first, commit] })).eligible, true);
  await tool({ kind: "assess", id: "other", verdict: "rework", evidence: "unfinished", commit: first });
  await assert.rejects(tool({ ...review, commits: [first] }), /延期/);
});
test("archived modules give back their worktree once released, and get it again when continued", async (t) => {
  const { env, control, command, setup, tool, modules } = example(t);
  const root = path.join(env.folder, "project"), data = path.join(env.folder, "data");
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git(env.folder, "init", "-q", "--bare", "-b", "main", "remote.git");
  git(env.folder, "init", "-q", "-b", "main", "project");
  for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.org"]]) git(root, "config", key, value);
  git(root, "commit", "--allow-empty", "-q", "-m", "baseline");
  git(root, "remote", "add", "origin", path.join(env.folder, "remote.git"));
  git(root, "push", "-q", "origin", "main");
  Object.assign(env, { folder: data, git: { ...env.git, ...(await import("../src/main/coordinationGit.ts")) }, projects: () => [{ id: "p", folder: root, name: "One" }] });
  modules.length = 0;
  const manager = { id: "none" };
  modules.push(manager);
  await setup("managed");
  const create = async (task) => env.runs.meta(JSON.parse(await tool({ kind: "create", task })).id);
  const done = await create("released"), open = await create("unreleased");
  for (const m of [done, open]) {
    m.managedLead = "claude";
    writeFileSync(path.join(m.workdir, m.id), "work\n");
    git(m.workdir, "add", ".");
    git(m.workdir, "commit", "-q", "-m", m.id);
  }
  git(done.workdir, "push", "-q", "origin", "HEAD:main");
  const settled = async () => { while (control.busy()) await new Promise((r) => setTimeout(r, 20)); };
  control.observe();
  await settled();
  assert.ok(existsSync(done.workdir), "still in use");
  done.archivedAt = open.archivedAt = 5;
  control.observe();
  await settled();
  assert.equal(existsSync(done.workdir), false);
  assert.equal(existsSync(open.workdir), true, "unreleased work is never thrown away");
  assert.equal(git(root, "branch", "--list", "studio/modules/*").split("\n").length, 1);
  assert.deepEqual(control.transferWorkdirs("p"), [open.workdir]);
  await control.restoreTree(open);
  await control.restoreTree(done);
  assert.deepEqual(new Set(control.transferWorkdirs("p")), new Set([open.workdir, done.workdir]));
  delete done.archivedAt;
  assert.ok(existsSync(path.join(done.workdir, done.id)), "starts again from the released state");
  assert.equal(control.access(modules[1], done, true), true);
  assert.equal(control.list().p.modules[done.id].tree.removed, undefined);
});
test("finished batches ask for their candidate branches to be removed, only in the studio's own repository", async (t) => {
  const { tool, command, data, control } = await reviewed(t, "auto");
  await tool({ kind: "submit" });
  await tick();
  assert.equal(data.dropped.length, 1);
  assert.ok(data.dropped[0][3], "the current batch keeps its branch until the next one starts");
  await tick();
  await command({ action: "next" });
  assert.equal(data.dropped.length, 2);
  assert.equal(data.dropped[1][3], undefined);
  await tick();
  assert.equal(control.list().p.version, "");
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

test("project export excludes coordination changes and accounts for queued follow-ups", async t => {
  const { env, control, setup, modules } = example(t);
  env.runs.isTransferring = id => id === "p";
  await assert.rejects(setup("managed"), /导出/);
  env.runs.isTransferring = () => false;
  await setup("managed");
  modules.push({ id: "another", startedAt: 5, projectId: "p", workdir: env.folder, status: "done" });
  env.runs.isTransferring = () => true;
  control.observe();
  assert.equal(control.busy("p"), false);
  env.runs.isTransferring = () => false;
  control.observe();
  assert.equal(control.busy("p"), true);
  assert.equal(control.busy("another-project"), false);
});
