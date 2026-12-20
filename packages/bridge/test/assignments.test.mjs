import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
async function setup(t, env = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-dispatch-audit-"));
  const cwd = path.join(tmp, "cwd"),
    logs = path.join(tmp, "logs"),
    reg = path.join(tmp, "agents.json");
  fs.mkdirSync(cwd);
  const block = Promise.withResolvers(),
    started = Promise.withResolvers(),
    state = { unavailable: {} },
    calls = [];
  const server = http.createServer(async (req, res) => {
    const send = (value) => {
      res.end(JSON.stringify(value));
    };
    if (req.url === "/status") return send({ ok: true, unavailable: state.unavailable, quotas: state.quotas, quotaRetryAt: state.quotaRetryAt });
    if (req.url !== "/agent/run") return send({ ok: true, env: {} });
    let body = "";
    for await (const s of req) body += s;
    const q = JSON.parse(body);
    calls.push(q.agentId);
    if (q.agentId === "blocker") {
      started.resolve();
      await block.promise;
    }
    return send({ ok: true, text: "ok", usage: { inputTokens: 90, outputTokens: 10, totalTokens: 100 } });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  fs.writeFileSync(
    reg,
    JSON.stringify(["a", "b", "blocker", "c"].map((id) => ({ id, name: id, type: "openai", enabled: true, openai: { baseUrl: url, model: id } }))),
  );
  const c = new Client({ name: "dispatch-audit", version: "1" });
  await c.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
      env: {
        HOME: tmp,
        MAO_APP_TOKEN: "synthetic-local",
        MAO_APP_URL: url,
        MAO_PROJECT_DIR: cwd,
        MAO_TURN_ID: "turn",
        MAO_LOG_DIR: logs,
        MAO_AGENTS_PATH: reg,
        MAO_PARALLEL: "1",
        ...env,
      },
    }),
  );
  t.after(async () => {
    block.resolve();
    await c.close();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const call = async (name, args = {}) => {
    const r = await c.callTool({ name, arguments: args }, undefined, { timeout: 5000 });
    return { text: r.content[0].text, failed: !!r.isError };
  };
  const job = (agentId, fields = {}) => ({ agentId, task: "task", cwd, mode: "read-only", ...fields });
  const submit = async (...a) => {
    const r = await call("submit_task", job(...a));
    assert.equal(r.failed, false, r.text);
    return r.text.match(/delegation: (d\w+)/)[1];
  };
  return { state, calls, submit, call, job, block, started, logs };
}
test("Q1 入队后到启动前首选额度耗尽，已授权的其他候选人是否接手", async (t) => {
  const f = await setup(t);
  const x = await f.submit("blocker");
  await f.started.promise;
  const a = await f.submit("a", { alternatives: ["b"] });
  f.state.unavailable = { a: "本周期额度耗尽" };
  f.block.resolve();
  const r = await f.call("wait_all", { ids: [x, a] });
  const stats = JSON.parse((await f.call("task_stats")).text);

  assert.deepEqual(f.calls, ["blocker", "b"]);
  assert.equal(r.failed, false);
  assert.equal(stats.a?.failed ?? 0, 0);
});
test("Q2 提交时已不可用，授权候选会正常接手，点名时不改派", async (t) => {
  const f = await setup(t);
  f.state.unavailable = { a: "本周期额度耗尽" };
  const x = await f.submit("a", { alternatives: ["b"] });
  assert.ok(!(await f.call("wait_all", { ids: [x] })).failed);
  const y = await f.submit("a");
  assert.ok((await f.call("wait_all", { ids: [y] })).failed);

  assert.deepEqual(f.calls, ["b"]);
});
test("P0-3 有明确短期恢复时间的额度等待不占用执行名额，恢复前重新查询状态", async (t) => {
  const f = await setup(t);
  const retryAt = Date.now() + 800;
  f.state.unavailable = { a: "本周期额度耗尽" };
  f.state.quotaRetryAt = { a: retryAt };
  const id = await f.submit("a");
  const other = await f.submit("b");
  await f.call("wait_all", { ids: [other] });
  const task = JSON.parse((await f.call("list_tasks")).text).find((row) => row.id === id);
  assert.equal(task.state, "queued");
  assert.deepEqual(task.waitReason, { kind: "quota", agentId: "a", retryAt });
  assert.deepEqual(f.calls, ["b"]);
  f.state.unavailable = {};
  assert.equal((await f.call("wait_all", { ids: [id] })).failed, false);
  assert.deepEqual(f.calls, ["b", "a"]);
});

test("P0-1 MCP 验证快照只接受一次，并核对声明目录中新增的文件", async (t) => {
  const f = await setup(t);
  const cwd = f.job("a").cwd;
  fs.mkdirSync(path.join(cwd, "src"));
  const id = await f.submit("a", { writePaths: ["src/**"] });
  const ids = [id];
  await f.call("wait_all", { ids });
  const start = await f.call("begin_verification", { ids });
  assert.equal(start.failed, false, start.text);
  const token = start.text;
  fs.writeFileSync(path.join(cwd, "src", "new.ts"), "version two");
  const report = () => f.call("record_verification", { ids, command: "check", passed: true, summary: "ok", token });
  assert.match((await report()).text, /重新验证/);
  assert.equal((await report()).failed, true);
  assert.equal(JSON.parse((await f.call("list_tasks")).text)[0].verification.status, "stale");
  const child = await f.submit("b", { dependsOn: ids, requireVerified: true });
  assert.match((await f.call("wait_all", { ids: [child] })).text, /重新验证/);
  assert.deepEqual(f.calls, ["a"]);
  const retry = await f.call("begin_verification", { ids });
  assert.equal((await f.call("record_verification", { ids, command: "check", passed: true, summary: "ok", token: retry.text })).failed, false);
  assert.equal((await f.call("wait_all", { ids: [child] })).failed, false);
  assert.deepEqual(f.calls, ["a", "b"]);
});

test("Q3 批次中一个灵活任务占用了下一个任务的唯一候选", async (t) => {
  const picks = [];
  for (const flexibleFirst of [true, false]) {
    const f = await setup(t, { MAO_PARALLEL: "2", MAO_STRATEGY: "speed" });
    const tasks = [f.job("a", { alternatives: ["b"] }), f.job("a")];
    const r = await f.call("submit_tasks", { tasks: flexibleFirst ? tasks : tasks.reverse() });
    assert.equal(r.failed, false, r.text);
    const ids = [...r.text.matchAll(/delegation: (d\w+)/g)].map((m) => m[1]);
    assert.ok(!(await f.call("wait_all", { ids })).failed);
    picks.push([...r.text.matchAll(/delegation: d\w+ \((\w+)\)/g)].map((m) => m[1]));
  }

  assert.deepEqual(picks, [
    ["b", "a"],
    ["a", "b"],
  ]);
});
test("Q4 同一空闲状态下点名不受策略影响，提供候选才按额度排序", async (t) => {
  const f = await setup(t, { MAO_STRATEGY: "economy", MAO_QUOTAS: JSON.stringify({ a: "少", b: "多" }) });
  for (const params of [{}, { alternatives: ["b"] }]) {
    const id = await f.submit("a", params);
    assert.equal((await f.call("wait_all", { ids: [id] })).failed, false);
  }

  assert.deepEqual(f.calls, ["a", "b"]);
});
test("Q5 授权候选超出工作组，不会把任务发给组外人", async (t) => {
  const f = await setup(t, { MAO_GROUP: JSON.stringify({ lead: "lead", members: [{ id: "a" }] }) });
  f.state.unavailable = { a: "本周期额度耗尽" };
  const r = await f.call("submit_task", f.job("a", { alternatives: ["b"] }));
  assert.equal(r.failed, true);
  assert.deepEqual(f.calls, []);
});
test("Q6 指定模型的任务不允许候选池自动分派，整批校验失败不发起调用", async (t) => {
  const f = await setup(t);
  const r = await f.call("submit_tasks", { tasks: [f.job("a"), f.job("a", { model: "fixed", alternatives: ["b"] })] });
  assert.equal(r.failed, true);
  assert.match(r.text, /指定模型/);
  assert.deepEqual(f.calls, []);
});

test("实时额度优先于入队前快照并记录实际选择和旧策略，不复制任务正文", async (t) => {
  const f = await setup(t, { MAO_QUOTAS: JSON.stringify({ a: "多", b: "少" }) });
  f.state.quotas = { a: "少", b: "多" };
  const id = await f.submit("a", { alternatives: ["b"], task: "private-specification", kind: "test" });
  await f.call("wait_all", { ids: [id] });
  assert.deepEqual(f.calls, ["b"]);
  const raw = fs.readFileSync(path.join(f.logs, "dispatch-history.json"), "utf8");
  assert.ok(!raw.includes("private-specification"));
  const row = JSON.parse(raw).find((x) => x.id === id);
  assert.equal(row.who, "b");
  assert.equal(row.kind, "test");
  assert.equal(row.model, "b");
  assert.equal(row.candidates, 2);
  assert.equal(row.collected, true);
  assert.equal(row.legacyChoice, "a");
  const summary = await f.call("task_stats", { scheduling: true });
  assert.equal(summary.failed, false);
  assert.ok(!summary.text.includes("private-specification") && !summary.text.includes(id));
  const aggregate = JSON.parse(summary.text);
  assert.equal(aggregate.attempts, 1);
  assert.equal(aggregate.withAlternatives, 1);
  assert.equal(aggregate.changedChoice, 1);
  assert.equal(aggregate.uncollected, 0);
  assert.equal(aggregate.knownTokens, 100);
  assert.equal(aggregate.quality.unknown, 1);
  assert.deepEqual(f.calls, ["b"]);
});
test("候选全部失效时不启动任何成员，不把预检错误计为模型失败", async (t) => {
  const f = await setup(t);
  const x = await f.submit("blocker");
  await f.started.promise;
  const y = await f.submit("a", { alternatives: ["b"] });
  f.state.unavailable = { a: "用尽", b: "用尽" };
  f.block.resolve();
  const result = await f.call("wait_all", { ids: [x, y] });
  assert.ok(result.failed);
  assert.deepEqual(f.calls, ["blocker"]);
  const stats = JSON.parse((await f.call("task_stats")).text);
  assert.equal(stats.a?.failed ?? 0, 0);
  assert.equal(stats.a?.blocked, 1);
});

test("两条独立 MCP 连接共享本机同一账号的并发上限，另一账号不受影响", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cross-run-"));
  const env = { MAO_CAPACITY_DIR: dir, MAO_PARALLEL: "1" };
  const a = await setup(t, env),
    b = await setup(t, env),
    other = await setup(t, { ...env, MAO_CAPACITY_DIR: path.join(dir, "other") });
  try {
    const first = await a.submit("blocker");
    await a.started.promise;
    const queued = await b.submit("a");
    const independent = await other.submit("a");
    assert.equal((await other.call("wait_all", { ids: [independent] })).failed, false);
    await new Promise((resolve) => setTimeout(resolve, 320));
    assert.deepEqual(b.calls, []);
    a.block.resolve();
    await a.call("wait_all", { ids: [first] });
    assert.equal((await b.call("wait_all", { ids: [queued] })).failed, false);
    assert.deepEqual(b.calls, ["a"]);
  } finally {
    a.block.resolve();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test("跨进程同一成员被占用时，有明确备选的任务可以立即交给空闲成员", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cross-pick-"));
  const env = { MAO_CAPACITY_DIR: dir, MAO_PARALLEL: "3" };
  const a = await setup(t, env),
    b = await setup(t, env);
  try {
    const first = await a.submit("blocker");
    await a.started.promise;
    const queued = await b.submit("blocker", { alternatives: ["b"] });
    assert.equal((await b.call("wait_all", { ids: [queued] })).failed, false);
    assert.deepEqual(b.calls, ["b"]);
    a.block.resolve();
    await a.call("wait_all", { ids: [first] });
  } finally {
    a.block.resolve();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test("审批前的同文件写任务应等待，拒绝后再启动，结果仍需单独审查", async (t) => {
  const state = { hits: 0 };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-edit-"));
  try {
    const logs = path.join(dir, "logs");
    const { Scheduler } = await import("../dist/tasks.js");
    const run = async (who) => {
      state.hits++;
      return {
        result: {
          agent: who,
          status: "completed",
          ok: true,
          finalAnswer: "done",
          durationSec: 1,
          filesChanged: { added: ["doc.txt"], modified: [], deleted: [] },
          errors: [],
          stderrTail: "",
          exitCode: 0,
          logFile: "",
        },
        reviewId: "r" + who,
      };
    };
    const s = new Scheduler(run);
    const args = { cwd: logs, mode: "workspace-write", task: "update", writePaths: ["doc.txt"] };
    const [a, b] = s.submitBatch([
      { who: "one", args },
      { who: "two", args },
    ]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.hits, 1);
    assert.equal(s.list()[1].state, "queued");
    s.reviewed("rone", false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.hits, 2);
    assert.equal(s.list()[1].state, "review");
    s.reviewed("rtwo", true);
    await s.wait([a, b]);
    s.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
