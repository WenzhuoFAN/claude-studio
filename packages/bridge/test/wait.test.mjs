import { test } from "node:test";
import assert from "node:assert/strict";
import { Scheduler } from "../dist/tasks.js";

test("a wait heartbeat is explicitly pending and the same IDs can be collected later", async (t) => {
  let complete;
  const scheduler = new Scheduler(() => new Promise((resolve) => (complete = resolve)));
  const id = scheduler.submit("one", { task: "x", cwd: process.cwd() }, false, false);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const waiting = scheduler.wait([id]);
  t.mock.timers.tick(46000);
  const progress = await waiting;
  assert.match(progress.text, /^PENDING/);
  assert.ok(progress.text.includes(id));
  assert.match(progress.text, /wait_all/);
  assert.doesNotMatch(progress.text, /引导/);
  t.mock.timers.reset();
  complete({
    result: { ok: true, agent: "one", status: "completed", finalAnswer: "42", errors: [], filesChanged: { added: [], modified: [], deleted: [] }, durationSec: 46 },
  });
  const final = await scheduler.wait([id]);
  assert.match(final.text, /42/);
  assert.doesNotMatch(final.text, /PENDING/);
});

test("a direct assignment answers before Antigravity gives up on the call, and names the task", async (t) => {
  let complete;
  const scheduler = new Scheduler(() => new Promise((resolve) => (complete = resolve)));
  const id = scheduler.submit("one", { task: "x", cwd: process.cwd() }, true, false);
  process.env.MAO_CALL_SEC = "150";
  t.after(() => delete process.env.MAO_CALL_SEC);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const waiting = scheduler.wait([id], false, true);
  t.mock.timers.tick(151000);
  const progress = await waiting;
  assert.match(progress.text, /^PENDING/);
  assert.ok(progress.text.includes(id));
  assert.match(progress.text, /wait_delegation/);
  assert.equal(progress.isError, false);
  t.mock.timers.reset();
  complete({
    result: { ok: true, agent: "one", status: "completed", finalAnswer: "42", errors: [], filesChanged: { added: [], modified: [], deleted: [] }, durationSec: 151 },
  });
  assert.match((await scheduler.wait([id], false, true)).text, /42/);
});

test("a queued task starts even when its timer fires a moment early", async (t) => {
  const now = Date.now;
  t.after(() => (Date.now = now));
  const at = now() + 60;
  let asked = 0, early = true;
  // Timers may fire one millisecond before the clock shows their time. The clock then moves on between two readings.
  Date.now = () => {
    const time = now();
    return early && time >= at ? ((early = false), at - 1) : time;
  };
  const done = { ok: true, agent: "one", status: "completed", finalAnswer: "42", errors: [], filesChanged: { added: [], modified: [], deleted: [] }, durationSec: 0 };
  const scheduler = new Scheduler(async () => ({ result: done }), async (who) => (asked++ ? who : { kind: "quota", agentId: who, retryAt: at }));
  const id = scheduler.submit("one", { task: "x", cwd: process.cwd() }, false, false);
  const late = new Promise((resolve) => setTimeout(resolve, 2000, { text: "never started" }).unref());
  assert.match((await Promise.race([scheduler.wait([id]), late])).text, /42/);
  assert.equal(early, false);
});
