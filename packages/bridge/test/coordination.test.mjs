import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-scheduling-audit-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
process.env.MAO_LOG_DIR = tmp;
process.env.MAO_PARALLEL = "3";
process.env.MAO_QUOTAS = "{}";
process.env.MAO_TURN_ID = "audit";
delete process.env.MAO_BOARD_PATH;
const src = (p) => new URL("../../../" + p, import.meta.url);
const { Scheduler } = await import(src("packages/bridge/dist/tasks.js"));
const { choose, stats, record } = await import(src("packages/bridge/dist/coordination.js"));
const { ComputerController } = await import(src("apps/desktop/src/main/computerController.ts"));
const job = (name, fields = {}) => ({ task: name, cwd: tmp, mode: "read-only", ...fields });
const outcome = (agent, fields = {}) => ({
  result: {
    agent,
    status: "completed",
    ok: true,
    durationSec: 10,
    usage: { totalTokens: 120 },
    finalAnswer: "done",
    filesChanged: { added: [], modified: [], deleted: [] },
    exitCode: 0,
    errors: [],
    logFile: "",
    stderrTail: "",
    ...fields,
  },
});
const drain = () => new Promise((r) => setImmediate(r));
test("S1 同任务前一次还在执行，retryOf 是否仍会同时启动", async () => {
  const names = [],
    gate = Promise.withResolvers();
  const scheduler = new Scheduler(async (who) => {
    names.push(who);
    await gate.promise;
    return outcome(who);
  });
  const first = scheduler.submit("a", job("same task"));
  let second;
  try {
    second = scheduler.submit("b", job("same task", { retryOf: first }));
  } catch {}
  const n = names.length;
  gate.resolve();
  await scheduler.wait(second ? [first, second] : [first]);
  scheduler.close();

  assert.equal(n, 1);
});
test("S2 任务没有验证通过，后继不得运行", async () => {
  const names = [];
  const scheduler = new Scheduler(async (who) => {
    names.push(who);
    return outcome(who);
  });
  const a = scheduler.submit("source", job("source"));
  await scheduler.wait([a]);
  scheduler.verify([a], "test", false, "failed");
  const b = scheduler.submit("downstream", job("downstream", { dependsOn: [a] }));
  const blocked = await scheduler.wait([b]);
  scheduler.close();

  assert.equal(blocked.isError, true);
  assert.deepEqual(names, ["source"]);
});
test("S3 执行失败的消耗与未上报用量不应被混淆", async () => {
  const bad = outcome("failed-sample", { ok: false, status: "failed", usage: { totalTokens: 19000, cachedInputTokens: 7000 } }).result;
  await record(bad.agent, bad);
  const s = stats().get(bad.agent);

  assert.equal(s.uncachedTokens + (s.failedUncachedTokens || 0), 12000);
});
test("S4 评分上限及顺序观测，组内两位同质量、均空闲、耗时相同", async () => {
  for (const [id, n] of [
    ["expensive", 240000],
    ["small", 40000],
  ])
    await record(id, outcome(id, { usage: { totalTokens: n } }).result);
  for (const strategy of ["balanced", "speed", "economy"]) {
    process.env.MAO_STRATEGY = strategy;
    assert.equal(choose(["expensive", "small"], []), "small");
  }
});
test("S5 同一资料的两次运行不能同时调用同一成员，释放后排队任务可继续", async (t) => {
  const dir = path.join(tmp, "capacity");
  process.env.MAO_CAPACITY_DIR = dir;
  t.after(() => delete process.env.MAO_CAPACITY_DIR);
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers();
  let active = 0,
    peak = 0,
    count = 0;
  const run = async (who) => {
    count++;
    active++;
    peak = Math.max(peak, active);
    started.resolve();
    await gate.promise;
    active--;
    return outcome(who);
  };
  const a = new Scheduler(run),
    b = new Scheduler(run);
  const first = a.submit("common", job("one"));
  await started.promise;
  const second = b.submit("common", job("two"));
  await new Promise((resolve) => setTimeout(resolve, 80));
  gate.resolve();
  await Promise.all([a.wait([first]), b.wait([second])]);
  a.close();
  b.close();
  assert.equal(peak, 1);
  assert.equal(count, 2);
});
test("S6 首次获取画面失败后另一成员应能接手", async () => {
  const driver = {
    observe: async (id) => {
      if (id === "missing") throw new Error("屏幕已断开");
      return { displayId: "1", width: 12, height: 12, text: "sample", image: undefined };
    },
    input: async () => {
      throw new Error("no input in this test");
    },
  };
  const c = new ComputerController(
    driver,
    (actor) => ({ leadId: "a", readOnly: true, turnReadOnly: true, permission: "plan", name: actor.agentId, conversation: "test" }),
    async () => true,
  );
  const a = { runId: "run", turnId: "turn", agentId: "a" },
    b = { ...a, agentId: "b", taskId: "d1000000000000000" };
  const first = await c.run(a, { action: "observe", displayId: "missing" });
  const second = await c.run(b, { action: "observe" });
  await c.run(a, { action: "release" });
  const third = await c.run(b, { action: "observe" });

  assert.ok(!first.ok && second.ok);
});
test("S7 依赖和优先级对照，单成员单路执行，批内高优先级先动", async () => {
  const names = [];
  const scheduler = new Scheduler(async (w, a) => {
    names.push(a.task);
    await drain();
    return outcome(w);
  });
  const ids = scheduler.submitBatch([
    { who: "same", args: job("low", { priority: 1 }) },
    { who: "same", args: job("high", { priority: 8 }) },
  ]);
  await scheduler.wait(ids);
  scheduler.close();
  assert.deepEqual(names, ["high", "low"]);
});
test("S8 组长审批与后续验证的时间顺序", async () => {
  const calls = [],
    gate = Promise.withResolvers();
  const s = new Scheduler(async (w, a) => {
    calls.push(w);
    if (w === "first") return { ...outcome(w), reviewId: "rfoo", checks: [] };
    await gate.promise;
    return outcome(w);
  });
  const a = s.submit("first", job("first"));
  const b = s.submit("second", job("second", { dependsOn: [a] }));
  await drain();
  assert.deepEqual(calls, ["first"]);
  s.reviewed("rfoo", true);
  s.verify([a], "test", false, "failed");

  gate.resolve();
  await s.wait([b]);
  s.close();
  assert.deepEqual(calls, ["first", "second"]);
});
test("S9 已知预检失败的提案，即使刚获批准也挡住后继任务", async () => {
  const calls = [];
  const s = new Scheduler(async (who) => {
    calls.push(who);
    return { ...outcome(who), reviewId: "rproblem", checks: ["invalid JSON"] };
  });
  const a = s.submit("first-check", job("first"));
  await drain();
  s.reviewed("rproblem", true);
  const b = s.submit("downstream-check", job("next", { dependsOn: [a] }));
  assert.equal((await s.wait([b])).isError, true);
  assert.deepEqual(calls, ["first-check"]);
  s.close();
});

test("等待明确验证时审批不会放行，验证完成后才可开工", async () => {
  const names = [];
  const s = new Scheduler(async (who) => {
    names.push(who);
    return who === "first" ? { ...outcome(who), reviewId: "rverify", checks: [] } : outcome(who);
  });
  const a = s.submit("first", job("first"));
  await drain();
  const b = s.submit("second", job("second", { dependsOn: [a], requireVerified: true }));
  s.reviewed("rverify", true);
  assert.deepEqual(names, ["first"]);
  const pending = await s.wait([b]);
  assert.match(pending.text, /record_verification/);
  assert.match(pending.text, new RegExp(a));
  s.verify([a], "run tests", true, "passed");
  assert.equal((await s.wait([b])).isError, false);
  assert.deepEqual(names, ["first", "second"]);
  s.close();
});
test("同一返工链不能重复排队，待审及批内重复均不产生副作用", async () => {
  const s = new Scheduler(async (who) => ({ ...outcome(who), reviewId: "rfirst", checks: [] }));
  const a = s.submit("first", job("first"));
  await drain();
  const retry = job("retry", { retryOf: a });
  assert.throws(() => s.submit("second", retry), /返工|重试|待审/);
  s.reviewed("rfirst", false);
  assert.throws(
    () =>
      s.submitBatch([
        { who: "a", args: retry },
        { who: "b", args: retry },
      ]),
    /返工|重试/,
  );
  assert.equal(s.list().length, 1);
  s.close();
});
test("长结果首尾可见，完整内容按编号分页，已交付只登记一次", async () => {
  const output = "START" + "a".repeat(15000) + "MIDDLE" + "z".repeat(30000) + "END_MARKER";
  const s = new Scheduler(async (who) => outcome(who, { finalAnswer: output }));
  const id = s.submit("long", job("long"));
  const r = await s.wait([id]);
  assert.match(r.text, /END_MARKER/);
  assert.match(r.text, /read_task_result/);
  assert.ok(r.text.length < 32000);
  assert.ok(s.page(id, 14000).includes("MIDDLE"));
  assert.equal(s.list()[0].collected, true);
  await s.wait([id]);
  const receipts = fs
    .readFileSync(path.join(tmp, "tasks-audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse)
    .filter((e) => e.id === id && e.k === "task_collected");
  assert.equal(receipts.length, 1);
  s.close();
});

test("相同输出文件或桌面操作串行，独立任务可同时运行", async () => {
  for (const fields of [{ mode: "workspace-write", writePaths: ["src/file.js"] }, { kind: "desktop" }]) {
    const gate = Promise.withResolvers(),
      started = [];
    const s = new Scheduler(async (who) => {
      started.push(who);
      await gate.promise;
      return outcome(who);
    });
    const ids = s.submitBatch([
      { who: "a", args: job("x", fields) },
      { who: "b", args: job("y", fields) },
      { who: "c", args: job("other") },
    ]);
    assert.deepEqual(started, ["a", "c"]);
    gate.resolve();
    await s.wait(ids);
    assert.deepEqual(started, ["a", "c", "b"]);
    s.close();
  }
});
test("启动预检期间取消或前置任务验证失败，绝不启动后继", async () => {
  for (const cancelled of [false, true]) {
    const gate = Promise.withResolvers(),
      calls = [];
    const s = new Scheduler(
      async (who) => {
        calls.push(who);
        return outcome(who);
      },
      async (who) => {
        if (who === "b") await gate.promise;
        return who;
      },
    );
    const a = s.submit("a", job("a"));
    await s.wait([a]);
    const b = s.submit("b", job("b", { dependsOn: [a] }));
    if (cancelled) s.cancel(b, "user");
    else s.verify([a], "test", false, "failed");
    gate.resolve();
    assert.ok((await s.wait([b])).isError);
    assert.deepEqual(calls, ["a"]);
    s.close();
  }
});

test("跨会话等待审批只占用目标文件，不占用成员或其他文件的空闲名额", async (t) => {
  const dir = path.join(tmp, "review-capacity");
  process.env.MAO_CAPACITY_DIR = dir;
  t.after(() => delete process.env.MAO_CAPACITY_DIR);
  const fields = { mode: "workspace-write", writePaths: ["src/test.js"] };
  const first = new Scheduler(async (who) => ({ ...outcome(who), reviewId: "review" }));
  const calls = [];
  const second = new Scheduler(async (who, args) => {
    calls.push(args.task);
    return outcome(who);
  });
  try {
    first.submit("dev", job("edit", fields));
    await drain();
    await drain();
    assert.equal(first.list()[0].state, "review");
    const [edit, read] = second.submitBatch([
      { who: "other", args: job("overlapping", { ...fields, writePaths: ["src/**"] }) },
      { who: "dev", args: job("elsewhere", { ...fields, writePaths: ["ev.js"] }) },
    ]);
    await second.wait([read]);
    assert.deepEqual(calls, ["elsewhere"]);
    first.reviewed("review", true);
    await second.wait([edit]);
    assert.deepEqual(calls, ["elsewhere", "overlapping"]);
  } finally {
    second.close();
    first.close();
  }
});

test("取消请求在运行进程停止前不能产生收取回执或允许重派", async () => {
  const gate = Promise.withResolvers();
  const s = new Scheduler(async (who) => {
    await gate.promise;
    return outcome(who, { ok: false, status: "cancelled", finalAnswer: "" });
  });
  const id = s.submit("a", job("slow"));
  try {
    const pending = await s.cancelForLead(id, "still stopping");
    assert.match(pending, /^PENDING.*wait_all/);
    assert.equal(s.list()[0].collected, false);
    assert.throws(() => s.submit("a", job("retry", { retryOf: id })), /仍在运行/);
    gate.resolve();
    const result = await s.wait([id]);
    assert.match(result.text, /status: cancelled/);
    assert.equal(s.list()[0].collected, true);
  } finally {
    gate.resolve();
    s.close();
  }
});
