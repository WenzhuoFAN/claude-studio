import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "starweave-stall-"));
after(() => fs.rmSync(tmp, { force: true, recursive: true }));
process.env.MAO_LOG_DIR = tmp;
process.env.MAO_TURN_ID = "stall";
delete process.env.MAO_CAPACITY_DIR;
const { Scheduler } = await import("../dist/tasks.js");
const load = () => import("../dist/stall.js");

test("probe is local, deferred and debounced; tool progress clears the warning immediately", async () => {
  const { StallWatch } = await load();
  let now = 1, probes = 0;
  const changes = [];
  const watch = new StallWatch((id, reason) => changes.push({ id, reason }), () => now, () => { probes++; return "alive"; });
  watch.start("one", "codex");
  now += 180_000;
  watch.tick();
  assert.equal(probes, 1);
  assert.equal(changes.length, 0);
  now += 30_000;
  watch.tick();
  assert.equal(changes[0].reason.kind, "stalled");
  assert.equal(changes[0].reason.agentId, "codex");
  assert.equal(changes[0].reason.minutes, 3);
  now += 60_000;
  watch.tick();
  assert.equal(changes.length, 1);
  watch.beat("one", "tool");
  assert.equal(changes.length, 2);
  assert.equal(changes[1].reason, undefined);
  watch.stop("one");
  now += 1000_000;
  watch.tick();
  assert.equal(changes.length, 2);
});

test("reasoning, long builds and live output get separate grace periods", async () => {
  const { StallWatch, classifyActivity } = await load();
  let now = 0;
  const changed = [];
  const watch = new StallWatch((id, r) => changed.push([id, r?.kind]), () => now);
  watch.start("deep", "codex", "xhigh");
  watch.start("build", "claude");
  watch.start("alive", "api");
  const kind = classifyActivity({ type: "item.started", item: { type: "command_execution", command: "npm run build" } });
  assert.equal(kind, "compile");
  watch.beat("build", kind);
  for (let i = 0; i < 7; i++) { now += 60_000; watch.beat("alive", "output"); watch.tick(); }
  assert.deepEqual(changed, []);
  now += 60_000; watch.tick();
  now += 30_000; watch.tick();
  assert.deepEqual(changed, [["deep", "stalled"]]);
  watch.stop("alive");
  now += 240_000; watch.tick();
  now += 31_000; watch.tick();
  assert.equal(changed.at(-1)[0], "build");
  watch.stop("build"); watch.stop("deep");
});

test("a quiet child has one structured wait reason, recovers on output, and is never re-executed", async t => {
  const { heartbeat } = await load();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const gate = Promise.withResolvers();
  let count = 0;
  const s = new Scheduler(async () => { count++; return gate.promise; });
  t.after(() => s.close());
  const id = s.submit("codex", { cwd: tmp, mode: "read-only", task: "read the docs" });
  t.mock.timers.tick(180_000);
  assert.equal(s.list()[0].waitReason, undefined);
  t.mock.timers.tick(31_000);
  assert.equal(s.list()[0].waitReason?.kind, "stalled");
  heartbeat(id, "output");
  assert.equal(s.list()[0].waitReason, undefined);
  assert.equal(count, 1);
  gate.resolve({ result: { agent: "codex", status: "completed", ok: true, durationSec: 220,
    finalAnswer: "ok", filesChanged: { added: [], modified: [], deleted: [] }, errors: [] } });
  await s.wait([id]);
  const rows = fs.readFileSync(path.join(tmp, "tasks-stall.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(rows.filter(e => e.id === id && e.waitReason?.kind === "stalled").length, 1);
  assert.equal(rows.filter(e => e.id === id && e.k === "task_responsive").length, 1);
});

test("scheduler honors the effective configured reasoning level even without a per-call override", async t => {
  const previous = process.env.MAO_CODEX_EFFORT;
  process.env.MAO_CODEX_EFFORT = "xhigh";
  t.after(() => { if (previous === undefined) delete process.env.MAO_CODEX_EFFORT; else process.env.MAO_CODEX_EFFORT = previous; });
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const gate = Promise.withResolvers();
  const s = new Scheduler(async () => gate.promise);
  t.after(() => s.close());
  const id = s.submit("codex", { cwd: tmp, mode: "read-only", task: "analyze" });
  t.mock.timers.tick(180_000);
  t.mock.timers.tick(30_000);
  assert.equal(s.list()[0].waitReason, undefined);
  t.mock.timers.tick(270_000);
  t.mock.timers.tick(30_000);
  assert.equal(s.list()[0].waitReason?.kind, "stalled");
  gate.resolve({ result: { agent: "codex", status: "completed", ok: true, durationSec: 511,
    finalAnswer: "done", filesChanged: { added: [], modified: [], deleted: [] }, errors: [] } });
  await s.wait([id]);
});

test("a transient store or log failure cannot crash the worker or permanently lose a stall transition", async t => {
  const { StallWatch } = await load();
  let now = 0;
  const delivered = [];
  let busy = true;
  t.mock.method(console, "warn", () => {});
  const watch = new StallWatch((id, reason) => {
    if (busy) throw new Error("busy");
    delivered.push([id, reason?.kind]);
  }, () => now, () => "alive");
  watch.start("job", "codex");
  t.after(() => watch.stop("job"));
  now += 180_000;
  watch.tick();
  now += 30_000;
  assert.doesNotThrow(() => watch.tick());
  busy = false;
  now += 15_000;
  watch.tick();
  assert.deepEqual(delivered, [["job", "stalled"]]);
  busy = true;
  assert.doesNotThrow(() => watch.beat("job", "output"));
  busy = false;
  now += 15_000;
  watch.tick();
  watch.tick();
  assert.deepEqual(delivered, [["job", "stalled"], ["job", undefined]]);
});

test("streaming API log progress can clear an existing warning before the response ends", async () => {
  const { StallWatch } = await load();
  let now = 0, streaming = false;
  const transitions = [];
  const watch = new StallWatch((_id, reason) => transitions.push(reason?.kind), () => now, () => streaming ? "progress" : "quiet");
  watch.start("api", "glm");
  try {
    watch.beat("api", "output", undefined, "mock.log");
    now += 180_000;
    watch.tick();
    now += 30_000;
    watch.tick();
    streaming = true;
    now += 15_000;
    watch.tick();
    assert.deepEqual(transitions, ["stalled", undefined]);
  } finally { watch.stop("api"); }
});
