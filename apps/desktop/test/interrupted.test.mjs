import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { DispatchStore } from "../../../packages/bridge/src/dispatchStore.ts";
import { ActionIndex } from "../src/shared/actions.ts";
import { deriveCards, deriveTasks, taskState } from "../src/renderer/src/derive.ts";
import { needLabel, needsByRun, needText, stopText, waitingItems, whyInterrupted } from "../src/renderer/src/needs.ts";
import { calls, finish, opts, project, studio } from "./run-fixture.mjs";

const LOST = "组长连接意外中断，未自动重放任务";
const number = (events) => events.map((e, i) => ({ ...e, seq: i + 1, t: (i + 1) * 1000 }));
/** What a user's log of 12-30 holds: the lead's call timed out, it answered, and the task never left the queue. */
const queued = (id) => [
  { k: "user", text: "问" },
  { k: "delegate", id, who: "codex", task: "分析", mode: "read-only", queued: true },
  { k: "task_wait", id, waitReason: { kind: "member", agentId: "codex" } },
  { k: "delegate_result", id, who: "codex", ok: false, status: "cancelled", files: [], error: "对话已结束", durationSec: 439 },
  { k: "task_interrupted", id, who: "codex", task: "分析", reason: LOST, at: 5000, waitReason: { kind: "member", agentId: "codex" } },
];
const done = [{ k: "result", ok: true }, { k: "exit", code: 0, stopped: false }];
const crashed = [{ k: "exit", code: null, stopped: false }];
const pending = (events, status) => {
  const index = new ActionIndex();
  for (const e of number(events)) index.accept(e);
  return index.pending({ id: "r", title: "对话", status, startedAt: 1 });
};

test("a task the lead left in the queue does not wait for the user once the turn is done", () => {
  assert.deepEqual(pending([...queued("a"), ...done], "done"), []);
  // Written again after the project folder was moved, as older versions did.
  const again = [...queued("a"), ...done, { k: "transfer" }, queued("a").at(-1)];
  assert.deepEqual(pending(again, "done"), []);
  const cards = deriveCards(number(again));
  assert.equal(cards.length, 1);
  assert.deepEqual(taskState(cards[0]), { tone: "cancelled", label: "已取消" });
  const model = deriveTasks(cards);
  assert.equal(model.counts.failed, 0);
  assert.equal(model.tasks[0].seconds, 0);
  assert.match(stopText(cards[0], model.byId), /一直在排队（等待 ChatGPT 空闲），没有开始.*不用你处理/);
});

test("work cut off by a crash keeps asking, also after a later turn about something else", () => {
  for (const end of [crashed, [{ k: "result", ok: false }, { k: "exit", code: 1 }], [{ k: "result", ok: true }, { k: "exit", code: 0, stopped: true }]]) {
    const events = [...queued("a"), ...end, { k: "user", text: "另一件事" }, ...done];
    const [item, ...rest] = pending(events, "done");
    assert.equal(item.taskId, "a");
    assert.equal(rest.length, 0);
    const [card] = deriveCards(number(events));
    assert.equal(taskState(card).label, "已中断");
    assert.equal(stopText(card, new Map()), "中断原因：组长的程序中途断开了");
  }
});

test("every place says the same about an interruption, without words of the scheduler", () => {
  const items = pending([...queued("a"), ...crashed], "interrupted");
  assert.equal(needText(items[0]), "ChatGPT 的任务中断了：组长的程序中途断开了");
  assert.equal(needLabel(needsByRun(items)[0]), "ChatGPT 中断，点开继续");
  const [run] = pending([{ k: "user", text: "问" }, ...crashed], "interrupted");
  assert.equal(needText(run), "上次的对话中断了：组长还在工作时应用或电脑关闭了");
  assert.equal(needLabel(needsByRun([run])[0]), "上次中断，点开继续");
  for (const reason of ["验证期间进程退出，原结果不能放行", "审查期间进程退出，未批准的改动需要重新派发", "调度进程意外退出，任务已中断"])
    assert.doesNotMatch(whyInterrupted(reason), /进程|调度|派发|放行/);
  assert.match(whyInterrupted("审查期间进程退出，未批准的改动需要重新派发 · 已提交 2 个文件 · 已写入 1 · 待审 1"), /已写入 1/);
  assert.deepEqual(waitingItems(items, [{ id: "r", status: "running" }]), []);
  assert.equal(waitingItems(items, [{ id: "r", status: "interrupted" }]).length, 1);
});

test("the studio drops such a record, also one an older version left behind", async () => {
  const r = studio();
  const db = new DispatchStore(join(dirname(project), "dispatch"));
  try {
    const m = await r.start("排队后答完", project, "p1", opts);
    const id = "d" + randomBytes(8).toString("hex");
    const job = { id, runId: m.id, turn: "t", leader: "gemini", project, cwd: project, task: "分析", who: "codex", mode: "read-only",
      dependsOn: [], writePaths: [], revision: 1, queuedAt: Date.now(), state: "queued", pid: process.pid, binding: { root: project, paths: [], digests: [] } };
    r.pushExternal(m.id, { k: "delegate", id, who: "codex", task: "分析", queued: true });
    db.save(job);
    db.interrupt(job, LOST);
    // While the lead works, and when its turn is over.
    await r.listActions();
    r.pushExternal(m.id, { k: "delegate_result", id, who: "codex", ok: false, status: "cancelled", files: [] });
    finish(calls.at(-1));
    assert.equal(r.meta(m.id).status, "done");
    assert.equal((await r.listActions()).some((a) => a.runId === m.id), false);
    assert.equal(db.get(id), undefined);
    db.save(job);
    db.interrupt(job, LOST);
    const again = studio();
    const count = again.events(m.id).length;
    assert.equal((await again.listActions()).some((a) => a.runId === m.id), false);
    assert.equal(db.get(id), undefined);
    assert.equal(again.events(m.id).length, count);
  } finally { db.close(); }
});
