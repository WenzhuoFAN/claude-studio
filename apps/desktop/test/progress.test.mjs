import test from "node:test";
import assert from "node:assert/strict";
import { ProgressStore, inProgress, splitProjects } from "../src/renderer/src/progress.ts";
import { deriveCards, deriveTasks } from "../src/renderer/src/derive.ts";

/** Feeds events to a store and reads what it shows. */
const follow = () => {
  const store = new ProgressStore(0), log = [];
  const now = () => new Promise((done) => {
    const off = store.subscribe(() => { off(); done(store.get("run")); });
    store.accept("run", { k: "exit", seq: 0, t: 0 }); // publishes, and is overwritten by the events below
    for (const e of log) store.accept("run", e);
  });
  return {
    log,
    add: (...events) => { for (const e of events) log.push({ seq: log.length + 1, t: 1000 * (log.length + 1), ...e }); return now(); },
  };
};
const task = (id, who, task, extra) => ({ k: "delegate", id, who, task, queued: true, ...extra });
const start = (id, who) => ({ k: "task_started", id, who });
const end = (id, extra) => ({ k: "delegate_result", id, who: "codex", ok: true, status: "completed", files: [], answer: "x".repeat(9000), ...extra });

test("a turn goes from the lead's own steps to its members and back", async () => {
  const run = follow();
  assert.deepEqual(await run.add({ k: "user", text: "" }), { since: 1000, members: [], text: "思考中" });
  assert.equal((await run.add({ k: "tool", id: "1", name: "Read", summary: "README.md" })).text, "读取文件（README.md）");
  for (const [name, summary, shown] of [
    ["Read", "/Users/demo/My Projects/docs/P01 需求.md", "读取文件（P01 需求.md）"],
    ["Edit", "C:\\Demo\\src\\map（旧）.ts", "编辑文件（map（旧）.ts）"],
    ["list_dir", "src/", "查看目录（src/）"],
    ["Bash", "cat src/a.ts && ls docs/api", "读取文件（a.ts）、查看目录（api）"],
    ["Grep", "input/output", "搜索内容（input/output）"],
  ]) assert.equal((await run.add({ k: "tool", id: name, name, summary })).text, shown);
  assert.equal((await run.add({ k: "text", text: "\n## 先看**接口**，再看 [测试](a.ts)\n然后动手" })).text, "先看接口，再看 测试");
  assert.deepEqual(await run.add({ k: "tool", id: "2", name: "mcp__mao-bridge__consult_deputy", summary: "" }, { k: "delegate", id: "d0", who: "gemini", mode: "discuss", task: "[组长·副组长讨论] 你是副组长" }),
    { since: 1000, members: ["gemini"], text: "与副组长讨论" });
  assert.equal((await run.add(end("d0"), { k: "tool", id: "3", name: "Bash", summary: "npm test" })).text, "运行测试");
});

test("one task is named, several are counted like in the dispatch panel", async () => {
  const run = follow();
  assert.deepEqual(await run.add(task("d1", "codex", "# 编写检索接口\n细节…")), { since: undefined, members: [], text: "任务排队中" });
  assert.deepEqual(await run.add(start("d1", "codex")), { since: undefined, members: ["codex"], text: "编写检索接口" });
  assert.deepEqual(await run.add(task("d2", "deepseek", "补测试"), start("d2", "kimi"), task("d3", "codex", "写文档", { dependsOn: ["d1"] })),
    { since: undefined, members: ["codex", "kimi"], text: "已完成 0/3 项" });
  assert.deepEqual(await run.add(end("d1")), { since: undefined, members: ["kimi"], text: "已完成 1/3 项 · 补测试" });
  assert.equal((await run.add(end("d2", { ok: false, status: "failed" }))).text, "已完成 1/3 项 · 任务排队中");
  // Finished work that waits for its review is not done yet, a rejected one neither.
  assert.equal((await run.add(start("d3", "codex"), end("d3", { reviewId: "r3" }), { k: "tool", id: "9", name: "mcp__mao-bridge__wait_all", summary: "" })).text, "已完成 1/3 项 · 思考中");
  assert.equal((await run.add({ k: "task_review", id: "d3", approved: true })).text, "已完成 2/3 项 · 思考中");
  assert.equal((await run.add({ k: "verdict", id: "d1", pass: false, text: "漏了空输入" })).text, "已完成 1/3 项 · 思考中");
  const { counts, tasks } = deriveTasks(deriveCards(run.log));
  assert.deepEqual([counts.done, tasks.length], [1, 3]);
});

test("the clock starts with the message that began the turn", async () => {
  const run = follow();
  await run.add({ k: "user", text: "开始" });
  assert.equal((await run.add({ k: "user", text: "补一句", steer: "live", sid: "s1" }, { k: "steer_ack", sid: "s1" })).since, 1000, "A message into the running turn does not restart it");
  // A queued message is recorded in the turn before its own.
  const store = new ProgressStore(0);
  const shown = new Promise((done) => store.subscribe(() => done([store.get("a"), store.get("b")])));
  for (const e of [{ k: "user", text: "", t: 1 }, { k: "user", text: "", steer: "queued", sid: "s", t: 5 }, { k: "exit", t: 7 }, { k: "steer_ack", sid: "s", t: 8 }]) store.accept("a", e);
  for (const e of [{ k: "user", text: "", t: 1 }, { k: "exit", t: 7 }]) store.accept("b", e);
  assert.deepEqual(await shown, [{ since: 8, members: [], text: "思考中" }, undefined]);
});

test("bursts of events are shown together, unchanged progress keeps its identity", async () => {
  const store = new ProgressStore(5);
  let calls = 0;
  store.subscribe(() => calls++);
  const pause = () => new Promise((r) => setTimeout(r, 30));
  for (let i = 0; i < 200; i++) store.accept("a", { k: "tool", id: "" + i, name: "Read", summary: "a.ts", t: i });
  await pause();
  const first = store.get("a");
  store.accept("a", { k: "tool", id: "x", name: "Read", summary: "a.ts", t: 300 });
  store.accept("a", { k: "worker", id: "d1", who: "codex", kind: "say", text: "…", t: 301 });
  await pause();
  assert.deepEqual([calls, store.get("a") === first, first.text], [2, true, "读取文件（a.ts）"]);
});

test("projects in progress stay in their usual order, the others follow by last use", () => {
  const run = (id, status, lastAt, extra) => ({ id, status, startedAt: 1, lastAt, ...extra });
  const running = run("a", "running", 5), done = run("b", "done", 9), old = run("c", "done", 3);
  const asks = new Set(["c"]);
  assert.deepEqual([running, done, old].map((r) => inProgress(r, asks, [])), [true, false, true]);
  assert.deepEqual([running, done, old].map((r) => inProgress(r, new Set(), ["b"])), [true, true, false]);
  assert.equal(inProgress({ ...done, archivedAt: 4 }, asks, ["b"]), false);
  const project = (name, createdAt, runs, live = []) => ({ project: { name, createdAt }, runs, live });
  const list = [project("empty", 7, []), project("p1", 1, [old]), project("p2", 2, [running], [running]), project("p3", 3, [old, done]), project("p4", 4, [done], [done])];
  const { live, rest } = splitProjects(list);
  assert.deepEqual([live, rest].map((l) => l.map((p) => p.project.name)), [["p2", "p4"], ["p3", "empty", "p1"]]);
});
