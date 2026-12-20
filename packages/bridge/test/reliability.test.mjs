// Two actual Bridge processes, isolated profile and workspace, no model/network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "studio-p2-"));
  const project = join(root, "work");
  const capacity = join(root, "profile");
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(capacity);
  writeFileSync(join(project, "src/A.ts"), "old");
  const workers = [];
  t.after(async () => {
    for (const child of workers) if (child.exitCode === null && !child.signalCode) {
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit;
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  async function worker(id, options = {}) {
    const logs = join(root, id);
    mkdirSync(logs, { recursive: true });
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("MAO_")));
    const child = fork(new URL("./phase2-worker.mjs", import.meta.url), [], {
      execArgv: [], env: { ...env, MAO_LEAD: "lead-" + id, MAO_CONVERSATION_ID: id, MAO_PROJECT_DIR: project,
        MAO_CAPACITY_DIR: capacity, MAO_LOG_DIR: logs, MAO_BOARD_PATH: join(capacity, "board.json"),
        MAO_TURN_ID: "turn-" + id, P2_JOB: JSON.stringify(options) },
    });
    workers.push(child);
    const messages = [];
    child.on("message", (m) => messages.push(m));
    const waitFor = async (what) => {
      for (let i = 0; i < 150; i++) {
        const m = messages.find((m) => m.what === what);
        if (m) return m;
        if (child.exitCode !== null) break;
        await delay(20);
      }
      assert.fail("no " + what + " from " + id + " " + JSON.stringify(messages));
    };
    const { taskId } = await waitFor("submitted");
    return { messages, child, waitFor, taskId, logs, command: (cmd) => child.send(cmd), crash: async () => {
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit;
    }};
  }
  return { project, capacity, worker };
}

test("Phase 2 overlapping directory leases identify the leader, wait and wake on release", async (t) => {
  const { worker } = fixture(t);
  const owner = await worker("a", { writePaths: ["src/**"] });
  await owner.waitFor("started");
  const next = await worker("b", { task: "different instruction" });
  const { job } = await next.waitFor("state");
  assert.equal(job.state, "queued");
  assert.equal(job.waitReason.kind, "external_files");
  assert.equal(job.waitReason.holder.taskId, owner.taskId);
  assert.equal(job.waitReason.holder.leader, "lead-a");
  assert.equal(job.waitReason.holder.runId, "a");
  assert.deepEqual(job.waitReason.holder.paths, ["src/A.ts"]);
  assert.ok(!next.messages.some((m) => m.what === "started"));
  owner.command("finish");
  await next.waitFor("started");
  next.command("finish");
  assert.equal((await next.waitFor("done")).job.state, "done");
});

test("Phase 2 unknown output reserves the workspace and a cancelled waiter never runs", async (t) => {
  const { worker } = fixture(t);
  const a = await worker("a", { writePaths: null });
  await a.waitFor("started");
  const b = await worker("b", { task: "other" });
  assert.equal((await b.waitFor("state")).job.waitReason.kind, "external_files");
  b.command("cancel");
  await b.waitFor("done");
  a.command("finish");
  await a.waitFor("done");
  assert.equal(b.messages.filter((m) => m.what === "started").length, 0);
});

test("Phase 2 same intent with reordered paths does not execute twice even after the first succeeds", async (t) => {
  const { worker } = fixture(t);
  const a = await worker("a", { writePaths: ["src/A.ts", "src/B.ts"] });
  await a.waitFor("started");
  const b = await worker("b", { writePaths: ["src/B.ts", "./src/A.ts"] });
  const state = (await b.waitFor("state")).job;
  assert.equal(state.conflict.kind, "duplicate");
  assert.equal(state.conflict.holder.taskId, a.taskId);
  assert.ok(!b.messages.some((m) => m.what === "started"));
  a.command("finish");
  await a.waitFor("done");
  const c = await worker("c", { writePaths: ["src/A.ts", "src/B.ts"] });
  assert.equal((await c.waitFor("state")).job.conflict.kind, "duplicate");
  const d = await worker("d", { writePaths: ["src/C.ts"] });
  await d.waitFor("started");
});

test("Phase 2 a symlink alias cannot bypass an active writer", { skip: process.platform === "win32" }, async (t) => {
  const { worker, project } = fixture(t);
  symlinkSync(join(project, "src"), join(project, "alias"));
  const a = await worker("a");
  await a.waitFor("started");
  const b = await worker("b", { task: "alias", writePaths: ["alias/A.ts"] });
  assert.equal((await b.waitFor("state")).job.waitReason.kind, "external_files");
});

test("Phase 2 crash recovery retains wait, SHA-256 and owner, releases only dead leases on reconnect", async (t) => {
  const { worker, capacity } = fixture(t);
  const a = await worker("a");
  await a.waitFor("started");
  const b = await worker("b", { task: "different" });
  await b.waitFor("state");
  const { DispatchStore } = await import("../dist/dispatchStore.js");
  const db = new DispatchStore(capacity);
  t.after(() => db.close());
  assert.equal(db.get(a.taskId).state, "running");
  assert.equal(db.get(b.taskId).waitReason.kind, "external_files");
  assert.equal(db.get(a.taskId).binding.digests[0].sha256, createHash("sha256").update("old").digest("hex"));
  db.reconcile();
  assert.equal(db.interrupted().length, 0);
  await a.crash();
  await b.waitFor("started");
  const job = db.get(a.taskId);
  assert.equal(job.state, "interrupted");
  assert.equal(job.previous, "running");
  assert.match(job.reason, /中断|退出/);
  assert.equal(job.who, "member-a");
  assert.equal(job.lease, undefined);
  assert.equal(db.get(b.taskId).state, "running");
  assert.equal(db.interrupted().length, 1);
});

test("Phase 2 begin_verification survives a hard crash and cannot become a pass by restart", async (t) => {
  const { worker, capacity } = fixture(t);
  const a = await worker("a", { verify: true });
  const { token, dependent } = await a.waitFor("verifying");
  await a.crash();
  const b = await worker("b", { task: "after crash" });
  await b.waitFor("started");
  const { DispatchStore } = await import("../dist/dispatchStore.js");
  const db = new DispatchStore(capacity);
  t.after(() => db.close());
  const job = db.get(a.taskId);
  assert.equal(job.state, "interrupted");
  assert.equal(job.previous, "verifying");
  assert.equal(job.checking.token, token);
  assert.equal(job.checking.revision, job.revision);
  assert.equal(job.checking.digests[0].sha256, createHash("sha256").update("old").digest("hex"));
  assert.notEqual(job.verification?.status, "passed");
  const downstream = db.get(dependent);
  assert.equal(downstream.state, "interrupted");
  assert.equal(downstream.previous, "queued");
  assert.deepEqual(downstream.waitReason, { kind: "verification", taskId: job.id });
  assert.equal(downstream.requireVerified, true);
  assert.equal(downstream.canRedispatch, false);
});

test("Phase 2 partially reviewed actual outputs stay leased through an owner crash and retain per-file decisions", async t => {
  const { project, capacity, worker } = fixture(t);
  const a = await worker("a", { partial: true });
  assert.equal((await a.waitFor("partial")).decision.complete, false);
  const b = await worker("b", { task: "touch unexpected output", writePaths: ["src/extra.ts"] });
  const state = (await b.waitFor("state")).job;
  assert.equal(state.waitReason?.kind, "external_files");
  assert.equal(state.waitReason.holder.taskId, a.taskId);
  assert.deepEqual(state.waitReason.holder.paths, ["src/extra.ts"]);
  await a.crash();
  await b.waitFor("started");
  const { DispatchStore } = await import("../dist/dispatchStore.js");
  const db = new DispatchStore(capacity);
  t.after(() => db.close());
  const job = db.get(a.taskId);
  assert.equal(job.previous, "review");
  assert.equal(job.state, "interrupted");
  assert.equal(job.canRedispatch, false);
  assert.equal(job.fileReviews.find(f => f.path === "src/A.ts").status, "approved_written");
  assert.equal(job.fileReviews.find(f => f.path === "src/extra.ts").status, "pending");
  assert.equal(job.binding.digests.find(f => f.path === "src/A.ts").sha256, createHash("sha256").update("approved").digest("hex"));
  assert.equal(job.binding.digests.find(f => f.path === "src/extra.ts").sha256, null);
  assert.equal(readFileSync(join(project, "src/A.ts"), "utf8"), "approved");
  assert.throws(() => readFileSync(join(project, "src/extra.ts")), /ENOENT/);
});

test("Phase 2 manual board claims and scheduled writers exclude each other in both directions", async (t) => {
  const { worker, capacity } = fixture(t);
  const file = join(capacity, "board.json");
  const board = { conversations: { other: { title: "另一个组长", status: "running", claims: [{ path: "src/**", reason: "review" }] } } };
  writeFileSync(file, JSON.stringify(board));
  const a = await worker("a");
  const { job } = await a.waitFor("state");
  assert.equal(job.waitReason?.kind, "external_files");
  assert.equal(job.waitReason.holder.runId, "other");
  assert.equal(job.waitReason.holder.source, "claim");
  assert.equal(a.messages.some(m => m.what === "started"), false);
  board.conversations.other.claims = [];
  writeFileSync(file, JSON.stringify(board));
  await a.waitFor("started");
  const b = await worker("b", { task: "independent", writePaths: ["outside"] });
  await b.waitFor("started");
  b.command("claim");
  assert.match((await b.waitFor("claim")).result, /冲突/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).conversations.b.claims, []);
});

test("Phase 2 simultaneous same-intent requests with different models produce exactly one worker", async (t) => {
  const { worker } = fixture(t);
  const both = await Promise.all([worker("a", { model: "x" }), worker("b", { model: "y" })]);
  const states = (await Promise.all(both.map(w => w.waitFor("state")))).map(m => m.job);
  assert.equal(states.filter(j => j.state === "running").length, 1);
  assert.equal(states.filter(j => j.conflict?.kind === "duplicate").length, 1);
  assert.equal(both.flatMap(w => w.messages.filter(m => m.what === "started")).length, 1);
});

test("Phase 2 reconnect interrupts queued work without disrupting another live writer", async (t) => {
  const { worker, capacity } = fixture(t);
  const owner = await worker("a");
  await owner.waitFor("started");
  const queued = await worker("b", { task: "waiting" });
  await queued.waitFor("state");
  queued.command("disconnect");
  await queued.waitFor("done");
  const { DispatchStore } = await import("../dist/dispatchStore.js");
  const db = new DispatchStore(capacity);
  t.after(() => db.close());
  db.reconcile();
  assert.equal(db.get(queued.taskId).state, "interrupted");
  assert.equal(db.get(queued.taskId).waitReason.kind, "external_files");
  assert.equal(db.get(owner.taskId).lease.id, owner.taskId);
});

test("Phase 2 wildcard output reservations cover the directory without blocking unrelated files", async (t) => {
  const { worker } = fixture(t);
  const a = await worker("a", { writePaths: ["src/*.ts"] });
  await a.waitFor("started");
  const b = await worker("b", { task: "edit A" });
  const c = await worker("c", { task: "other", writePaths: ["src-other/file.ts"] });
  assert.equal((await b.waitFor("state")).job.waitReason?.kind, "external_files");
  await c.waitFor("started");
});

test("Phase 2 authorized redispatch is single-use across Bridge reconnects and rechecks bytes at admission", async (t) => {
  const { worker, capacity, project } = fixture(t);
  const a = await worker("a");
  await a.waitFor("started");
  await a.crash();
  const { DispatchStore } = await import("../dist/dispatchStore.js");
  const db = new DispatchStore(capacity);
  t.after(() => db.close());
  db.reconcile();
  const task = db.get(a.taskId);
  assert.equal(task.canRedispatch, true);
  db.claimInterrupted(task.id, "a", task.interruptedAt);
  db.armRedispatch(task.id, "fresh");
  const connect = async (turn, expected) => {
    const child = fork(new URL("./phase2-worker.mjs", import.meta.url), [], {
      execArgv: [], env: { ...process.env, MAO_LEAD: "lead-a", MAO_CONVERSATION_ID: "a", MAO_PROJECT_DIR: project,
        MAO_CAPACITY_DIR: capacity, MAO_LOG_DIR: a.logs, MAO_TURN_ID: turn, P2_JOB: JSON.stringify({ recover: task.id }) },
    });
    t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL"); });
    const [msg] = await once(child, "message");
    assert.equal(msg.what, expected, JSON.stringify(msg));
    if (expected === "submitted") {
      assert.notEqual(msg.taskId, task.id);
      const [next] = await once(child, "message");
      assert.equal(next.what, "started");
      assert.equal(db.get(msg.taskId).who, task.who);
      assert.equal(db.get(msg.taskId).task, task.task);
      child.send("finish");
      await once(child, "message");
    }
    const ended = once(child, "exit");
    child.kill("SIGKILL");
    await ended;
    return msg;
  };
  await connect("wrong", "declined");
  assert.equal(db.get(task.id).state, "interrupted");
  writeFileSync(join(project, "src/A.ts"), "new");
  assert.match((await connect("fresh", "declined")).message, /SHA-256/);
  writeFileSync(join(project, "src/A.ts"), "old");
  await connect("fresh", "submitted");
  assert.equal(db.get(task.id), undefined);
  await connect("fresh", "declined");
});

test("Phase 2 real MCP initialization consumes a recovery exactly once using the current registry", async (t) => {
  const { project, capacity, worker } = fixture(t);
  const original = await worker("a", { task: "inspect src/A.ts" });
  await original.waitFor("started");
  await original.crash();
  const { DispatchStore } = await import("../dist/dispatchStore.js");
  const db = new DispatchStore(capacity);
  t.after(() => db.close());
  db.reconcile();
  const task = db.get(original.taskId);
  db.claimInterrupted(task.id, "a", task.interruptedAt);
  db.armRedispatch(task.id, "replacement");
  const calls = [];
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const part of req) data += part;
    if (req.url === "/agent/run") calls.push(JSON.parse(data).agentId);
    res.end(JSON.stringify({ ok: true, text: "inspected", env: {}, quotas: {}, unavailable: {} }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  const registry = join(capacity, "agents.json");
  const def = { id: task.who, name: "local member", type: "openai", enabled: true, openai: { baseUrl: url, model: "fixture" } };
  const launch = async enabled => {
    writeFileSync(registry, JSON.stringify([{ ...def, enabled }]));
    const client = new Client({ name: "test-recovery", version: "1" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
      env: { HOME: capacity, TMPDIR: capacity + "/", MAO_APP_TOKEN: "test", MAO_APP_URL: url, MAO_AGENTS_PATH: registry,
        MAO_LOG_DIR: original.logs, MAO_PROJECT_DIR: project, MAO_CAPACITY_DIR: capacity, MAO_CONVERSATION_ID: "a",
        MAO_LEAD: "lead-a", MAO_TURN_ID: "replacement", MAO_RECOVERY_ID: task.id },
    }));
    const call = (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 5000 });
    try {
      const result = await call("list_tasks");
      if (result.isError) return result.content[0].text;
      const tasks = JSON.parse(result.content[0].text);
      assert.equal(tasks.length, 1);
      assert.equal(tasks[0].agentId, task.who);
      assert.notEqual(tasks[0].id, task.id);
      const done = await call("wait_all", { ids: [tasks[0].id] });
      assert.ok(!done.isError, done.content[0].text);
      return "accepted";
    } finally { await client.close(); }
  };
  assert.match(await launch(false), /停用/);
  assert.equal(db.get(task.id).state, "interrupted");
  assert.equal(await launch(true), "accepted");
  assert.match(await launch(true), /失效/);
  assert.deepEqual(calls, [task.who]);
  assert.equal(db.get(task.id), undefined);
});

test("Phase 2 cancellation is durable without prematurely releasing a living writer", async (t) => {
  const { capacity, worker } = fixture(t);
  const owner = await worker("a");
  await owner.waitFor("started");
  const { DispatchStore } = await import("../dist/dispatchStore.js");
  const db = new DispatchStore(capacity);
  t.after(() => db.close());
  owner.command("cancel");
  await owner.waitFor("state");
  db.reconcile();
  assert.equal(db.get(owner.taskId).lease.id, owner.taskId);
  await owner.crash();
  db.reconcile();
  assert.equal(db.get(owner.taskId), undefined);
  assert.deepEqual(db.interrupted(), []);
});

test("Phase 2 legacy lock cleanup respects live processes regardless of the lease age", async (t) => {
  const { capacity } = fixture(t);
  const { DispatchStore } = await import("../dist/dispatchStore.js");
  const db = new DispatchStore(capacity);
  t.after(() => db.close());
  const live = { id: "old", pid: process.pid, who: "codex", writes: [], at: 1 };
  writeFileSync(join(capacity, "leases.json"), JSON.stringify([live, { ...live, pid: 2147483647 }]));
  db.reconcile();
  assert.deepEqual(JSON.parse(readFileSync(join(capacity, "leases.json"), "utf8")), [live]);
});

test("Phase 2 distinct glob intentions serialize without being mistaken for an identical task", async (t) => {
  const { worker } = fixture(t);
  const a = await worker("a", { writePaths: ["src/*.ts"] });
  await a.waitFor("started");
  const b = await worker("b", { writePaths: ["src/*.css"] });
  assert.equal((await b.waitFor("state")).job.waitReason?.kind, "external_files");
  a.command("finish");
  await b.waitFor("started");
});

test("Phase 2 a newly discovered proposal cannot merge over another writer's reservation", async t => {
  const { project, worker } = fixture(t);
  const a = await worker("a", { writePaths: ["src/extra.ts"] });
  await a.waitFor("started");
  const b = await worker("b", { partial: true });
  await b.waitFor("partial");
  b.command("approveExtra");
  const { result } = await b.waitFor("extra");
  assert.deepEqual(result.conflicts, ["src/extra.ts"]);
  assert.equal(result.complete, false);
  assert.equal(result.fileReviews.find(f => f.path === "src/extra.ts").status, "pending");
  assert.throws(() => readFileSync(join(project, "src/extra.ts")), /ENOENT/);
});
