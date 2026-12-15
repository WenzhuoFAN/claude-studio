import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveCards } from "../src/renderer/src/derive.ts";

const tasks = ["codex", "gemini"].map((who, i) => ({ k: "delegate", who, id: "d" + i, t: i, task: "task" }));
const results = tasks.map((e) => ({ ...e, k: "delegate_result", ok: true, t: 5, files: [] }));
test("verdict targets its task regardless of finish order", () => {
  const cards = deriveCards([...tasks, ...results, { k: "verdict", id: "d0", pass: false }, { k: "verdict", id: "d1", pass: true }]);
  assert.deepEqual(
    cards.map((c) => c.verdict?.pass),
    [false, true],
  );
});
test("ambiguous historical verdicts never silently attach to a different task", () => {
  const cards = deriveCards([...tasks, ...results, { k: "verdict", pass: true }]);
  assert.deepEqual(
    cards.map((c) => c.verdict),
    [undefined, undefined],
  );
});
test("queue, start and review are distinct phases", () => {
  const start = [{ ...tasks[0], queued: true, dependsOn: ["x"] }];
  assert.equal(deriveCards(start)[0].queued, true);
  start.push({ k: "task_started", id: "d0", t: 4 });
  assert.equal(deriveCards(start)[0].startedAt, 4);
  start.push({ ...results[0], reviewId: "r1" });
  assert.equal(deriveCards(start)[0].reviewId, "r1");
  start.push({ k: "task_review", id: "d0", approved: true });
  assert.equal(deriveCards(start)[0].reviewId, undefined);
});

import { WorkerTail } from "../src/main/workers.ts";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
test("new turn consumes only its own logs, including split UTF-8 and identical prompts", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-tail-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const log = path.join(root, "tasks-current.jsonl");
  const events = [];
  const tail = new WorkerTail(root, (e) => events.push(e), "current");
  const call = JSON.stringify({ kind: "call", task: "same" }) + "\n";
  fs.writeFileSync(path.join(root, "old_codex.jsonl"), call);
  const task = { k: "delegate", id: "d2", who: "codex", task: "same" };
  fs.writeFileSync(log, JSON.stringify(task) + "\n" + JSON.stringify({ k: "log", id: "d2", who: "codex", file: "new_codex.jsonl" }) + "\n");
  const line = Buffer.from(call + JSON.stringify({ kind: "event", ev: { type: "item.completed", item: { type: "agent_message", text: "新回答" } } }) + "\n");
  const cut = line.indexOf("新") + 1;
  fs.writeFileSync(path.join(root, "new_codex.jsonl"), line.subarray(0, cut));
  tail.flush();
  fs.appendFileSync(path.join(root, "new_codex.jsonl"), line.subarray(cut));
  tail.stop();
  assert.equal(events[0]?.id, "d2");
  assert.deepEqual(
    events.filter((e) => e.k === "worker").map((e) => [e.id, e.text]),
    [["d2", "新回答"]],
  );
});

test("a failed test stays attached to the right task until a later rerun", () => {
  const events = [...tasks, ...results, { k: "verification", id: "d0", command: "node --test", passed: false, summary: "2 failures" }];
  assert.equal(deriveCards(events)[0].verification?.passed, false);
  assert.equal(deriveCards(events)[1].verification, undefined);
  events.push({ k: "verification", id: "d0", command: "node --test", passed: true, summary: "passed" });
  assert.equal(deriveCards(events)[0].verification.passed, true);
});

test("history loading keeps complete records when the last line was cut by a crash", async (t) => {
  const f = fs.mkdtempSync(path.join(os.tmpdir(), "studio-history-"));
  t.after(() => fs.rmSync(f, { recursive: true, force: true }));
  const file = path.join(f, "events.jsonl");
  fs.writeFileSync(file, '{"seq":2,"k":"text","text":"ok"}\n{"seq":3');
  const history = await import("../src/main/history.ts").catch(() => null);
  assert.ok(history?.readHistory);
  assert.deepEqual(
    (await history.readHistory(file)).map((e) => e.seq),
    [2],
  );
});

test("task progress distinguishes rejected, expired and failed checks from successful work", async () => {
  const { taskState } = await import("../src/renderer/src/derive.ts");
  const approved = [...tasks, ...results];
  const status = (extra) => taskState(deriveCards([...approved, ...extra])[0]);
  assert.equal(status([]).tone, "done");
  assert.equal(status([{ k: "task_review", id: "d0", approved: false }]).tone, "failed");
  assert.equal(status([{ k: "verification", id: "d0", passed: false }]).label, "验证失败");
  assert.equal(status([{ ...results[0], reviewId: "r" }, { k: "exit" }]).tone, "failed");
});

test("task labels, retries and verdicts survive multiple turns without crossing task boundaries", () => {
  const cards = deriveCards([
    { ...tasks[0], queued: true },
    results[0],
    { k: "exit", code: 0 },
    { ...tasks[0], id: "b", queued: true, task: "fix a separate issue" },
    { ...results[0], id: "b", ok: false },
    { k: "verdict", id: "d0", pass: true },
    { k: "verdict", id: "b", pass: false },
    { ...tasks[0], id: "c", queued: true, parentId: "b" },
    { ...results[0], id: "c" },
    { ...tasks[0], id: "d", queued: true, parentId: "c" },
    { k: "exit", code: 1 },
  ]);
  assert.equal(cards[0].verdict, undefined);
  assert.equal(cards[1].parentId, undefined);
  assert.equal(cards[1].verdict.pass, false);
  assert.match(cards[1].label, /2$/);
  assert.deepEqual(
    cards.slice(2).map((c) => c.parentId),
    ["b", "b"],
  );
  assert.match(cards[3].label, /#3$/);
  assert.equal(cards[3].status, "failed");
  assert.equal(cards[0].status, "done");
});

test("log edge reads ignore a torn tail and find UTF-8 records spanning multiple chunks", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-edges-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "history.jsonl");
  const { edgeEvent } = await import("../src/main/history.ts");
  assert.equal(edgeEvent(file, "last"), undefined);
  const first = { seq: 2, k: "user", text: "中文".repeat(24580) };
  const last = { seq: 99, k: "text", text: "长消息".repeat(14800) };
  fs.writeFileSync(file, ["", '{"k":"init","seq":1}', JSON.stringify(first), "", JSON.stringify(last), '{"k":'].join("\n"));
  assert.deepEqual(edgeEvent(file, "firstUser"), first);
  assert.deepEqual(edgeEvent(file, "last"), last);
  fs.writeFileSync(file, JSON.stringify(first));
  assert.deepEqual(edgeEvent(file, "last"), first);
  assert.deepEqual(edgeEvent(file, "firstUser"), first);
});
